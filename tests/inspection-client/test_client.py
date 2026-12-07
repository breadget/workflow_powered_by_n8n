"""Local HTTP and filesystem checks; no external services or Python packages."""

import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch


CLIENT_PATH = Path(__file__).resolve().parents[2] / "device" / "inspection" / "client.py"
spec = importlib.util.spec_from_file_location("inspection_client", CLIENT_PATH)
client = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)
TOKEN = "test-local-only-token-32-characters-minimum"


class LocalServer:
    def __init__(self, statuses):
        self.statuses = iter(statuses)
        self.requests = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                size = int(self.headers["Content-Length"])
                outer.requests.append({"path": self.path, "body": json.loads(self.rfile.read(size)),
                                       "auth": self.headers.get("Authorization")})
                status = next(outer.statuses, 200)
                self.send_response(status)
                if status == 302:
                    self.send_header("Location", "/should-not-be-followed")
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"ok":true}')

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


class InspectionClientTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.outbox = self.root / "outbox"
        self.manifest = client.make_demo(self.root)

    def tearDown(self):
        self.temporary.cleanup()

    def change_manifest(self, callback):
        value = json.loads(self.manifest.read_text())
        callback(value)
        self.manifest.write_text(json.dumps(value))

    def queue(self):
        path, created = client.enqueue(self.manifest, self.outbox)
        self.assertTrue(created)
        return path

    def test_offline_queue_snapshots_bytes_without_paths_or_token(self):
        with patch.object(client, "post_json", side_effect=AssertionError("offline enqueue used network")):
            path = self.queue()
        raw = path.read_text()
        envelope = json.loads(raw)
        self.assertEqual(envelope["delivery"]["status"], "pending")
        self.assertEqual(envelope["delivery"]["attempts"], 0)
        self.assertNotIn(str(self.root), raw)
        self.assertNotIn(TOKEN, raw)
        self.assertTrue(envelope["payload"]["simulated"])
        self.assertEqual(envelope["payload"]["defects"], [])
        for image in envelope["payload"]["images"]:
            self.assertEqual(set(image), {"direction", "mimeType", "dataBase64"})
            self.assertTrue(base64.b64decode(image["dataBase64"]).startswith(b"\x89PNG"))

    def test_queue_is_idempotent_and_conflicting_record_is_preserved(self):
        path = self.queue()
        original = path.read_bytes()
        same_path, created = client.enqueue(self.manifest, self.outbox)
        self.assertEqual(same_path, path)
        self.assertFalse(created)
        self.change_manifest(lambda value: value.update(sampleId="different"))
        with self.assertRaises(client.ClientError):
            client.enqueue(self.manifest, self.outbox)
        self.assertEqual(path.read_bytes(), original)

    def test_python_timestamp_is_normalized_to_service_milliseconds(self):
        self.change_manifest(lambda value: value.update(capturedAt="2026-10-24T05:56:03.779830Z"))
        payload = client.payload_from_manifest(self.manifest)
        self.assertEqual(payload["capturedAt"], "2026-10-24T05:56:03.779Z")
        self.assertRegex(client.now_iso(), r"\.\d{3}Z$")

    def test_sync_uses_snapshot_when_original_images_disappear(self):
        path = self.queue()
        expected = json.loads(path.read_text())["payload"]
        for image in (self.manifest.parent / "images").glob("*.png"):
            image.unlink()
        with LocalServer([201]) as server:
            summary = client.sync(self.outbox, server.url, TOKEN)
        self.assertEqual(summary["sent"], 1)
        self.assertEqual(server.requests[0]["body"], expected)
        self.assertEqual(server.requests[0]["auth"], "Bearer " + TOKEN)
        self.assertEqual(json.loads(path.read_text())["delivery"]["status"], "sent")
        self.assertTrue(path.exists(), "successful records remain available locally")

    def test_transient_server_error_retries_same_record(self):
        path = self.queue()
        with LocalServer([503, 200]) as server:
            summary = client.sync(self.outbox, server.url, TOKEN, backoff=0)
        self.assertEqual(summary["sent"], 1)
        self.assertEqual(len(server.requests), 2)
        self.assertEqual(server.requests[0]["body"], server.requests[1]["body"])
        self.assertEqual(json.loads(path.read_text())["delivery"]["attempts"], 2)

    def test_network_error_stays_pending_with_bounded_attempts(self):
        path = self.queue()
        with patch.object(client, "post_json", return_value=(None, "network_error")) as post:
            summary = client.sync(self.outbox, client.DEFAULT_URL, TOKEN, attempts=2, backoff=0)
        self.assertEqual(post.call_count, 2)
        self.assertEqual(summary["pending"], 1)
        self.assertEqual(json.loads(path.read_text())["delivery"]["status"], "pending")
        self.assertNotIn(TOKEN, path.read_text())

    def test_conflict_is_retained_without_retry(self):
        path = self.queue()
        before = json.loads(path.read_text())["payload"]
        with LocalServer([409]) as server:
            summary = client.sync(self.outbox, server.url, TOKEN, backoff=0)
        envelope = json.loads(path.read_text())
        self.assertEqual(len(server.requests), 1)
        self.assertEqual(summary["rejected"], 1)
        self.assertEqual(envelope["delivery"]["lastError"], "http_409")
        self.assertEqual(envelope["payload"], before)
        with patch.object(client, "post_json", side_effect=AssertionError("rejected record retried")):
            client.sync(self.outbox, client.DEFAULT_URL, TOKEN)

    def test_invalid_schema_response_is_retained_without_retry(self):
        path = self.queue()
        with LocalServer([422]) as server:
            summary = client.sync(self.outbox, server.url, TOKEN, backoff=0)
        self.assertEqual(len(server.requests), 1)
        self.assertEqual(summary["rejected"], 1)
        self.assertEqual(json.loads(path.read_text())["delivery"]["lastError"], "http_422")

    def test_redirect_is_not_followed(self):
        self.queue()
        with LocalServer([302]) as server:
            summary = client.sync(self.outbox, server.url, TOKEN, backoff=0)
        self.assertEqual(len(server.requests), 1)
        self.assertEqual(summary["rejected"], 1)

    def test_default_target_loopback_and_explicit_remote_opt_in(self):
        self.assertEqual(client.validate_url(client.DEFAULT_URL), "http://127.0.0.1:8040")
        for url in ("http://localhost:8040", "http://[::1]:8040"):
            self.assertEqual(client.validate_url(url), url)
        for url in ("https://example.com", "http://192.168.1.2:8040", "file:///tmp/test",
                    "http://user:password@localhost", "http://localhost/another-path", "http://localhost?key=secret"):
            with self.subTest(url=url), self.assertRaises(client.ClientError):
                client.validate_url(url)
        self.assertEqual(client.validate_url("https://example.com", True), "https://example.com")
        with self.assertRaises(client.ClientError):
            client.validate_url("http://example.com", True)

    def test_invalid_manifest_does_not_create_outbox(self):
        self.change_manifest(lambda value: value["images"].pop())
        with self.assertRaises(client.ClientError):
            client.enqueue(self.manifest, self.outbox)
        self.assertFalse(self.outbox.exists())

    def test_remote_image_url_is_not_downloaded(self):
        self.change_manifest(lambda value: value["images"][0].update(file="https://example.com/image.png"))
        with patch.object(client.urllib.request, "urlopen", side_effect=AssertionError("download attempted")):
            with self.assertRaises(client.ClientError):
                client.enqueue(self.manifest, self.outbox)

    def test_duplicate_defects_rejected(self):
        defect = {"id": "one", "direction": "front", "kind": "candidate", "confidence": None,
                  "bbox": {"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.2}}
        self.change_manifest(lambda value: value.update(defects=[defect, defect]))
        with self.assertRaises(client.ClientError):
            client.enqueue(self.manifest, self.outbox)

    def test_corrupt_outbox_file_preserved(self):
        self.outbox.mkdir()
        corrupt = self.outbox / "broken.json"
        corrupt.write_text("{incomplete")
        with patch.object(client, "post_json", side_effect=AssertionError("corrupt file uploaded")):
            summary = client.sync(self.outbox, client.DEFAULT_URL, TOKEN)
        self.assertEqual(summary["invalidOutbox"], 1)
        self.assertEqual(corrupt.read_text(), "{incomplete")

    def test_retry_limits_reject_unbounded_configuration(self):
        for options in ({"attempts": 0}, {"attempts": 100}, {"limit": 1001}, {"timeout": 61}, {"backoff": -1}):
            with self.subTest(options=options), self.assertRaises(client.ClientError):
                client.sync(self.outbox, client.DEFAULT_URL, TOKEN, **options)

    def test_missing_token_never_creates_a_request(self):
        with patch.dict(client.os.environ, {}, clear=True), self.assertRaises(client.ClientError):
            client.token_from_env()


if __name__ == "__main__":
    unittest.main()

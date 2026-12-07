"""v2 shares the existing durable uploader; no remote services are contacted."""

import base64
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

CLIENT_PATH = Path(__file__).resolve().parents[2] / "device/inspection/client.py"
spec = importlib.util.spec_from_file_location("inspection_client_v2", CLIENT_PATH)
client = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)


class V2ClientTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.path = client.make_demo(self.root)
        self.manifest = json.loads(self.path.read_text())
        self.manifest.update(schemaVersion=2, capturedAt=None,
                             processedAt="2026-11-13T01:00:00.123456Z",
                             result="review", detectorVerdict="CANDIDATES_FOUND")
        self.manifest["artifacts"] = [{"role": role, "file": self.manifest["images"][0]["file"]}
                                      for role in client.ARTIFACT_ROLES]
        self.manifest["fusedCandidates"] = [{
            "id": "candidate-1", "coordinateSpace": "fused", "kind": "scratch-candidate",
            "confidence": None, "bbox": {"x": 0.2, "y": 0.3, "width": 0.4, "height": 0.02},
            "measurements": {"majorAxisPx": 80, "minorAxisPx": 4, "aspectRatio": 20,
                             "areaPx": 400, "definition": client.MEASUREMENT_DEFINITION},
        }]

    def tearDown(self):
        self.temp.cleanup()

    def payload(self):
        self.path.write_text(json.dumps(self.manifest))
        return client.payload_from_manifest(self.path)

    def test_fused_candidate_is_once_and_capture_time_stays_unknown(self):
        payload = self.payload()
        self.assertIsNone(payload["capturedAt"])
        self.assertEqual(payload["processedAt"], "2026-11-13T01:00:00.123Z")
        self.assertEqual(len(payload["fusedCandidates"]), 1)
        self.assertNotIn("direction", payload["fusedCandidates"][0])
        self.assertEqual(payload["defects"], [])
        self.assertTrue(payload["simulated"])
        self.assertEqual(payload["result"], "review")
        for artifact in payload["artifacts"]:
            self.assertEqual(set(artifact), {"role", "mimeType", "dataBase64"})
            self.assertTrue(base64.b64decode(artifact["dataBase64"]).startswith(b"\x89PNG"))
        self.assertNotIn(str(self.root), json.dumps(payload))

    def test_v2_reuses_the_existing_atomic_outbox(self):
        self.payload()
        outbox = self.root / "outbox"
        path, created = client.enqueue(self.path, outbox)
        self.assertTrue(created)
        before = path.read_bytes()
        self.assertFalse(client.enqueue(self.path, outbox)[1])
        self.assertEqual(path.read_bytes(), before)

    def test_missing_fused_geometry_and_false_pass_are_rejected(self):
        for mutate in (
            lambda value: value.update(result="pass"),
            lambda value: value.update(detectorVerdict="NO_CANDIDATES"),
            lambda value: value.update(artifacts=[]),
            lambda value: value["fusedCandidates"][0].update(coordinateSpace="front"),
        ):
            original = json.loads(json.dumps(self.manifest))
            mutate(self.manifest)
            with self.assertRaises(client.ClientError):
                self.payload()
            self.manifest = original

    def test_extra_candidate_properties_are_not_transmitted(self):
        self.manifest["fusedCandidates"][0]["private"] = "SENSITIVE"
        self.manifest["fusedCandidates"][0]["measurements"]["private"] = "SENSITIVE"
        self.assertNotIn("SENSITIVE", json.dumps(self.payload()))


if __name__ == "__main__":
    unittest.main()

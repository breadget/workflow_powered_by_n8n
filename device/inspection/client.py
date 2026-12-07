#!/usr/bin/env python3
"""Offline-first inspection uploader. Python 3.10+, standard library only."""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import struct
import sys
import tempfile
import time
from typing import Any
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zlib


ROOT = Path(__file__).resolve().parents[2]
DEFAULT_WORK = ROOT / "work" / "inspection"
DEFAULT_URL = "http://127.0.0.1:8040"
DIRECTIONS = ("front", "right", "back", "left")
SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$")
PARAMETER_KEY = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_TOTAL_IMAGE_BYTES = 23 * 1024 * 1024
MAX_V2_IMAGE_BYTES = 46 * 1024 * 1024
ARTIFACT_ROLES = ("fused", "score", "mask", "overlay")
MEASUREMENT_DEFINITION = "min-area-rectangle-pixel-centres-v1"


class ClientError(ValueError):
    """A user-actionable local configuration or input error."""


def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def atomic_json(path: Path, value: Any) -> None:
    """Replace a JSON file only after the new bytes have reached local storage."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".upload-", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(canonical(value) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        try:
            directory_fd = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        except OSError:
            pass  # Some supported filesystems do not permit directory fsync.
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def read_json(path: Path) -> Any:
    try:
        with path.open(encoding="utf-8") as stream:
            return json.load(stream)
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ClientError(f"Cannot read JSON file: {path.name}") from exc


def text_field(value: Any, field: str, limit: int = 200) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise ClientError(f"{field} must be a non-empty string of at most {limit} characters")
    return value


def safe_id(value: Any, field: str) -> str:
    if not isinstance(value, str) or not SAFE_ID.fullmatch(value) or value in (".", ".."):
        raise ClientError(f"{field} must start with a letter or number and use 1–80 letters, numbers, underscores or hyphens")
    return value


def finite_number(value: Any, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ClientError(f"{field} must be a finite number")
    return value


def normalized_time(value: Any, field: str) -> str:
    if not isinstance(value, str):
        raise ClientError(f"{field} must be an ISO 8601 timestamp with timezone")
    try:
        timestamp = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
        if timestamp.tzinfo is None or timestamp.utcoffset() is None:
            raise ValueError("timezone missing")
    except ValueError as exc:
        raise ClientError(f"{field} must be an ISO 8601 timestamp with timezone") from exc
    return timestamp.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def fused_candidate(value: Any) -> dict[str, Any]:
    if (not isinstance(value, dict) or value.get("coordinateSpace") != "fused"
            or value.get("kind") != "scratch-candidate"):
        raise ClientError("fused candidates require the fused coordinate space and scratch-candidate kind")
    confidence = value.get("confidence")
    if confidence is not None and not 0 <= finite_number(confidence, "confidence") <= 1:
        raise ClientError("confidence must be between 0 and 1, or null")
    box = value.get("bbox")
    if not isinstance(box, dict):
        raise ClientError("fused candidate requires bbox")
    bbox = {key: finite_number(box.get(key), f"bbox.{key}")
            for key in ("x", "y", "width", "height")}
    if not (0 <= bbox["x"] < 1 and 0 <= bbox["y"] < 1
            and 0 < bbox["width"] <= 1 and 0 < bbox["height"] <= 1
            and bbox["x"] + bbox["width"] <= 1.00000001
            and bbox["y"] + bbox["height"] <= 1.00000001):
        raise ClientError("fused candidate bbox must fit the image")
    raw = value.get("measurements")
    if not isinstance(raw, dict) or raw.get("definition") != MEASUREMENT_DEFINITION:
        raise ClientError("unsupported pixel measurement definition")
    measurements = {key: finite_number(raw.get(key), f"measurements.{key}")
                    for key in ("majorAxisPx", "minorAxisPx", "aspectRatio", "areaPx")}
    if (measurements["minorAxisPx"] < 1 or measurements["majorAxisPx"] < measurements["minorAxisPx"]
            or measurements["aspectRatio"] < 1 or type(measurements["areaPx"]) is not int
            or measurements["areaPx"] < 1):
        raise ClientError("invalid pixel geometry")
    measurements["definition"] = MEASUREMENT_DEFINITION
    return {"id": safe_id(value.get("id"), "fusedCandidate.id"), "coordinateSpace": "fused",
            "kind": "scratch-candidate", "confidence": confidence, "bbox": bbox,
            "measurements": measurements}


def payload_from_manifest(manifest_path: Path) -> dict[str, Any]:
    """Snapshot images; file paths and unexpected manifest fields never enter requests."""
    manifest_path = manifest_path.resolve()
    manifest = read_json(manifest_path)
    if (not isinstance(manifest, dict) or type(manifest.get("schemaVersion")) is not int
            or manifest["schemaVersion"] not in (1, 2)):
        raise ClientError("manifest schemaVersion must be 1 or 2")
    version = manifest["schemaVersion"]
    payload: dict[str, Any] = {
        "schemaVersion": version,
        "recordId": safe_id(manifest.get("recordId"), "recordId"),
        "sampleId": text_field(manifest.get("sampleId"), "sampleId", 128),
        "deviceId": safe_id(manifest.get("deviceId"), "deviceId"),
        "capturedAt": manifest.get("capturedAt"),
        "simulated": manifest.get("simulated"),
        "result": manifest.get("result"),
        "algorithm": manifest.get("algorithm"),
        "parameters": manifest.get("parameters", {}),
        "defects": manifest.get("defects", []),
        "images": [],
        "notes": manifest.get("notes", ""),
    }
    if not (version == 2 and payload["capturedAt"] is None):
        payload["capturedAt"] = normalized_time(payload["capturedAt"], "capturedAt")
    if not isinstance(payload["simulated"], bool):
        raise ClientError("simulated must explicitly be true or false")
    if payload["result"] not in ("pass", "review", "fail", "error"):
        raise ClientError("result must be pass, review, fail or error")
    algorithm = payload["algorithm"]
    if not isinstance(algorithm, dict):
        raise ClientError("algorithm must contain name and version")
    payload["algorithm"] = {
        "name": text_field(algorithm.get("name"), "algorithm.name", 128),
        "version": text_field(algorithm.get("version"), "algorithm.version", 64),
    }
    parameters = payload["parameters"]
    if not isinstance(parameters, dict) or len(parameters) > 64:
        raise ClientError("parameters must be an object with at most 64 primitive values")
    for key, value in parameters.items():
        if not isinstance(key, str) or not PARAMETER_KEY.fullmatch(key):
            raise ClientError("parameter keys require 1–64 letters, numbers, dots, underscores or hyphens")
        if value is not None and not isinstance(value, (str, int, float, bool)):
            raise ClientError("parameter values must be string, number, boolean or null")
        if isinstance(value, float) and not math.isfinite(value):
            raise ClientError("parameter values must be finite")
        if isinstance(value, str) and len(value) > 500:
            raise ClientError("parameter strings must be at most 500 characters")
    defects = payload["defects"]
    if not isinstance(defects, list) or len(defects) > 1000:
        raise ClientError("defects must be an array with at most 1000 items")
    checked_defects = []
    defect_ids = set()
    for defect in defects:
        if not isinstance(defect, dict) or defect.get("direction") not in DIRECTIONS:
            raise ClientError("every defect requires a valid direction")
        confidence = defect.get("confidence")
        if confidence is not None and not 0 <= finite_number(confidence, "confidence") <= 1:
            raise ClientError("confidence must be between 0 and 1, or null")
        bbox = defect.get("bbox")
        if not isinstance(bbox, dict):
            raise ClientError("every defect requires a normalized bbox")
        coordinates = {key: finite_number(bbox.get(key), f"bbox.{key}") for key in ("x", "y", "width", "height")}
        if not (0 <= coordinates["x"] < 1 and 0 <= coordinates["y"] < 1
                and 0 < coordinates["width"] <= 1 and 0 < coordinates["height"] <= 1
                and coordinates["x"] + coordinates["width"] <= 1.00000001
                and coordinates["y"] + coordinates["height"] <= 1.00000001):
            raise ClientError("bbox must fit within the normalized image bounds")
        defect_id = safe_id(defect.get("id"), "defect.id")
        if defect_id in defect_ids:
            raise ClientError("defect.id must be unique within a record")
        defect_ids.add(defect_id)
        checked_defects.append({
            "id": defect_id,
            "direction": defect["direction"],
            "kind": text_field(defect.get("kind"), "defect.kind", 80),
            "confidence": confidence,
            "bbox": coordinates,
        })
    payload["defects"] = checked_defects
    if version == 2:
        if payload["result"] != "review" or payload["defects"]:
            raise ClientError("v2 baseline records require review and no direction-specific defects")
        payload["processedAt"] = normalized_time(manifest.get("processedAt"), "processedAt")
        candidates = manifest.get("fusedCandidates")
        if not isinstance(candidates, list) or len(candidates) > 1000:
            raise ClientError("fusedCandidates must contain at most 1000 entries")
        payload["fusedCandidates"] = [fused_candidate(candidate) for candidate in candidates]
        identifiers = [candidate["id"] for candidate in payload["fusedCandidates"]]
        if len(set(identifiers)) != len(identifiers):
            raise ClientError("fused candidate ids must be unique")
        expected = "CANDIDATES_FOUND" if candidates else "NO_CANDIDATES"
        if manifest.get("detectorVerdict") != expected:
            raise ClientError("detectorVerdict must agree with the candidate count")
        payload["detectorVerdict"] = expected
    if not isinstance(payload["notes"], str) or len(payload["notes"]) > 4000:
        raise ClientError("notes must be a string of at most 4000 characters")
    images = manifest.get("images")
    if not isinstance(images, list) or len(images) != 4:
        raise ClientError("exactly four local images are required")
    seen = set()
    total_image_bytes = 0
    for item in images:
        if not isinstance(item, dict) or item.get("direction") not in DIRECTIONS or item["direction"] in seen:
            raise ClientError("images require front, right, back and left exactly once")
        seen.add(item["direction"])
        local_path = item.get("file")
        if not isinstance(local_path, str) or not local_path or "://" in local_path:
            raise ClientError("image.file must be a local file path, never a URL")
        image_path = Path(local_path)
        if not image_path.is_absolute():
            image_path = manifest_path.parent / image_path
        try:
            if image_path.stat().st_size > MAX_IMAGE_BYTES:
                raise ClientError("each image must be at most 8 MiB")
            data = image_path.read_bytes()
        except OSError as exc:
            raise ClientError(f"Cannot read {item['direction']} image") from exc
        if not data:
            raise ClientError("image files must not be empty")
        total_image_bytes += len(data)
        raw_limit = MAX_TOTAL_IMAGE_BYTES if version == 1 else MAX_V2_IMAGE_BYTES
        if len(data) > MAX_IMAGE_BYTES or total_image_bytes > raw_limit:
            raise ClientError("each image must be at most 8 MiB and the record image limit must hold")
        if data.startswith(b"\x89PNG\r\n\x1a\n"):
            mime = "image/png"
        elif data.startswith(b"\xff\xd8\xff") and data.endswith(b"\xff\xd9"):
            mime = "image/jpeg"
        else:
            raise ClientError("images must be PNG or JPEG files")
        if item.get("mimeType", mime) != mime:
            raise ClientError("image.mimeType does not match the file signature")
        payload["images"].append({"direction": item["direction"], "mimeType": mime,
                                  "dataBase64": base64.b64encode(data).decode("ascii")})
    # Keep stable direction ordering so repeated enqueue operations compare identically.
    payload["images"].sort(key=lambda item: DIRECTIONS.index(item["direction"]))
    if version == 2:
        artifacts = manifest.get("artifacts")
        if not isinstance(artifacts, list) or len(artifacts) != 4:
            raise ClientError("v2 requires fused, score, mask and overlay artifacts")
        seen_roles = set()
        payload["artifacts"] = []
        for item in artifacts:
            if (not isinstance(item, dict) or item.get("role") not in ARTIFACT_ROLES
                    or item["role"] in seen_roles):
                raise ClientError("artifact roles must be unique and complete")
            seen_roles.add(item["role"])
            local = item.get("file")
            if not isinstance(local, str) or not local or "://" in local:
                raise ClientError("artifact.file must be a local path")
            path = Path(local)
            path = path if path.is_absolute() else manifest_path.parent / path
            try:
                if path.stat().st_size > MAX_IMAGE_BYTES:
                    raise ClientError("each artifact must be at most 8 MiB")
                raw = path.read_bytes()
            except OSError as exc:
                raise ClientError(f"Cannot read {item['role']} artifact") from exc
            if not raw.startswith(b"\x89PNG\r\n\x1a\n") or item.get("mimeType", "image/png") != "image/png":
                raise ClientError("artifacts must be PNG files")
            total_image_bytes += len(raw)
            if len(raw) > MAX_IMAGE_BYTES or total_image_bytes > MAX_V2_IMAGE_BYTES:
                raise ClientError("v2 images and artifacts exceed the 46 MiB total limit")
            payload["artifacts"].append({"role": item["role"], "mimeType": "image/png",
                                         "dataBase64": base64.b64encode(raw).decode("ascii")})
        payload["artifacts"].sort(key=lambda item: ARTIFACT_ROLES.index(item["role"]))
    return payload


def enqueue(manifest_path: Path, outbox: Path) -> tuple[Path, bool]:
    payload = payload_from_manifest(manifest_path)
    destination = outbox / (payload["recordId"] + ".json")
    if destination.exists():
        existing = read_json(destination)
        if not isinstance(existing, dict) or existing.get("payload") != payload:
            raise ClientError("recordId already queued with different content; use a new recordId")
        return destination, False
    envelope = {"outboxVersion": 1, "payload": payload,
                "delivery": {"status": "pending", "attempts": 0, "updatedAt": now_iso(),
                             "nextAttemptAt": None, "lastError": None}}
    atomic_json(destination, envelope)
    return destination, True


def validate_url(url: str, allow_remote: bool = False) -> str:
    try:
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.port == 0:
            raise ValueError("unsupported URL")
        if parsed.username is not None or parsed.password is not None or parsed.query or parsed.fragment:
            raise ValueError("credentials, query or fragment forbidden")
        if parsed.path not in ("", "/"):
            raise ValueError("base URL cannot contain a path")
        hostname = parsed.hostname.lower()
        loopback = hostname == "localhost"
        try:
            loopback = loopback or ipaddress.ip_address(hostname).is_loopback
        except ValueError:
            pass
        if not loopback and not allow_remote:
            raise ClientError("Remote URLs are disabled; use loopback or explicitly pass --allow-remote")
        if not loopback and parsed.scheme != "https":
            raise ClientError("Remote URLs require HTTPS")
        return url.rstrip("/")
    except (ValueError, AttributeError) as exc:
        if isinstance(exc, ClientError):
            raise
        raise ClientError("Invalid server base URL") from exc


def token_from_env() -> str:
    token = os.environ.get("INSPECTION_TOKEN", "")
    if len(token) < 32 or any(character.isspace() for character in token):
        raise ClientError("Set INSPECTION_TOKEN to at least 32 characters without whitespace")
    return token


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, new_url):
        return None


def post_json(base_url: str, endpoint: str, payload: dict, token: str, timeout: float) -> tuple[int | None, str]:
    request = urllib.request.Request(base_url + endpoint, data=canonical(payload).encode("utf-8"), method="POST",
                                     headers={"Content-Type": "application/json", "Authorization": "Bearer " + token})
    # Ignore system proxy variables and reject redirects, keeping local requests local.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(request, timeout=timeout) as response:
            response.read(1024)
            return response.status, ""
    except urllib.error.HTTPError as exc:
        # Server bodies may contain secrets or stack traces; persist only the status.
        return exc.code, f"http_{exc.code}"
    except (urllib.error.URLError, TimeoutError, OSError):
        return None, "network_error"


def sync(outbox: Path, base_url: str, token: str, *, attempts: int = 3, timeout: float = 10,
         backoff: float = 0.5, limit: int = 100) -> dict[str, int]:
    if not 1 <= attempts <= 5 or not 1 <= limit <= 1000 or not 0 < timeout <= 60 or not 0 <= backoff <= 10:
        raise ClientError("sync bounds: attempts 1–5, limit 1–1000, timeout (0,60], backoff 0–10")
    summary = {"sent": 0, "pending": 0, "rejected": 0, "skipped": 0, "invalidOutbox": 0}
    if not outbox.exists():
        return summary
    processed = 0
    for path in sorted(outbox.glob("*.json")):
        try:
            envelope = read_json(path)
            if (not isinstance(envelope, dict) or envelope.get("outboxVersion") != 1
                    or not isinstance(envelope.get("payload"), dict)
                    or not isinstance(envelope.get("delivery"), dict)):
                raise ClientError("Invalid outbox envelope")
            delivery = envelope["delivery"]
            if delivery.get("status") not in ("pending", "sent", "rejected"):
                raise ClientError("Invalid outbox delivery status")
            if delivery.get("status") != "pending":
                if delivery["status"] == "rejected":
                    summary["rejected"] += 1
                summary["skipped"] += 1
                continue
            if delivery.get("nextAttemptAt") and delivery["nextAttemptAt"] > now_iso():
                summary["skipped"] += 1
                summary["pending"] += 1
                continue
            if processed >= limit:
                summary["pending"] += 1
                summary["skipped"] += 1
                continue
            processed += 1
            for attempt in range(attempts):
                delivery["attempts"] += 1
                delivery["updatedAt"] = now_iso()
                # Persist the intent before network I/O; a crash resends the same recordId.
                atomic_json(path, envelope)
                status, error = post_json(base_url, "/v1/records", envelope["payload"], token, timeout)
                delivery["lastError"] = error or None
                delivery["updatedAt"] = now_iso()
                if status is not None and 200 <= status < 300:
                    delivery.update(status="sent", nextAttemptAt=None)
                elif status is not None and status < 500 and status not in (408, 425, 429):
                    delivery.update(status="rejected", nextAttemptAt=None)
                else:
                    delay = min(8.0, backoff * (2 ** min(delivery["attempts"] - 1, 8)))
                    delivery["nextAttemptAt"] = (
                        dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=delay)
                    ).isoformat(timespec="milliseconds").replace("+00:00", "Z")
                atomic_json(path, envelope)
                if delivery["status"] != "pending":
                    break
                if attempt + 1 < attempts:
                    time.sleep(delay)
            summary[delivery["status"]] += 1
        except (ClientError, KeyError, TypeError, ValueError):
            # Preserve corrupt files for inspection rather than delete or silently overwrite.
            summary["invalidOutbox"] += 1
    return summary


def synthetic_png(direction: str) -> bytes:
    """A synthetic camera placeholder, never a measured or inferred defect image."""
    width, height = 320, 240
    index = DIRECTIONS.index(direction)
    scanlines = bytearray()
    for y in range(height):
        scanlines.append(0)
        for x in range(width):
            border = 20 < x < width - 20 and 20 < y < height - 20
            shade = 208 + index * 6 if border else 36
            if 70 + index * 12 < x < 74 + index * 12 and 70 < y < 170:
                shade = 140
            scanlines.extend((shade, shade, shade))

    def chunk(kind: bytes, value: bytes) -> bytes:
        return struct.pack(">I", len(value)) + kind + value + struct.pack(">I", zlib.crc32(kind + value) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"tEXt", b"Description\x00SIMULATED fixture; no camera or detection algorithm")
            + chunk(b"IDAT", zlib.compress(bytes(scanlines))) + chunk(b"IEND", b""))


def make_demo(work: Path) -> Path:
    demo_dir = work / "demo" / ("demo-" + uuid.uuid4().hex[:12])
    image_dir = demo_dir / "images"
    image_dir.mkdir(parents=True, exist_ok=True)
    for direction in DIRECTIONS:
        (image_dir / f"{direction}.png").write_bytes(synthetic_png(direction))
    manifest = {"schemaVersion": 1, "recordId": demo_dir.name, "sampleId": "SIMULATED-LOCAL",
                "deviceId": "pi-local-demo", "capturedAt": now_iso(), "simulated": True,
                "result": "review", "algorithm": {"name": "synthetic-fixture-only", "version": "0.1.0"},
                "parameters": {"source": "generated-fixture", "detectorConnected": False}, "defects": [],
                "images": [{"direction": direction, "file": f"images/{direction}.png"} for direction in DIRECTIONS],
                "notes": "模拟联调记录：图片由程序生成，相机、ESP32 和检测算法均未接入。review 仅表示待人工查看，不是检测结论。"}
    path = demo_dir / "manifest.json"
    atomic_json(path, manifest)
    return path


def parser() -> argparse.ArgumentParser:
    cli = argparse.ArgumentParser(description="Local inspection upload preparation (Python stdlib only)")
    cli.add_argument("--outbox", type=Path, default=DEFAULT_WORK / "outbox")
    cli.add_argument("--url", default=DEFAULT_URL)
    cli.add_argument("--allow-remote", action="store_true", help="explicit opt-in for a future HTTPS remote server")
    commands = cli.add_subparsers(dest="command", required=True)
    enqueue_command = commands.add_parser("enqueue", help="snapshot local manifest and images without network I/O")
    enqueue_command.add_argument("manifest", type=Path)
    sync_command = commands.add_parser("sync", help="one bounded pass, then exit")
    sync_command.add_argument("--attempts", type=int, default=3)
    sync_command.add_argument("--timeout", type=float, default=10)
    sync_command.add_argument("--backoff", type=float, default=0.5)
    sync_command.add_argument("--limit", type=int, default=100)
    heartbeat = commands.add_parser("heartbeat", help="send one status update")
    heartbeat.add_argument("--device-id", required=True)
    heartbeat.add_argument("--name", default="本地检测设备")
    heartbeat.add_argument("--state", choices=("idle", "capturing", "analyzing", "error"), default="idle")
    door = heartbeat.add_mutually_exclusive_group()
    door.add_argument("--door-closed", dest="door_closed", action="store_const", const=True)
    door.add_argument("--door-open", dest="door_closed", action="store_const", const=False)
    carrier = heartbeat.add_mutually_exclusive_group()
    carrier.add_argument("--carrier-seated", dest="carrier_seated", action="store_const", const=True)
    carrier.add_argument("--carrier-absent", dest="carrier_seated", action="store_const", const=False)
    heartbeat.add_argument("--camera-connected", action=argparse.BooleanOptionalAction)
    heartbeat.add_argument("--light-controller-connected", action=argparse.BooleanOptionalAction)
    heartbeat.add_argument("--simulated", action="store_true")
    demo = commands.add_parser("demo", help="create explicitly simulated PNG fixtures and enqueue locally")
    demo.add_argument("--work", type=Path, default=DEFAULT_WORK)
    demo.add_argument("--sync", action="store_true", help="also upload to the selected local service")
    return cli


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    try:
        # Validate even offline commands so an accidental remote target is visible immediately.
        base_url = validate_url(args.url, args.allow_remote)
        if args.command == "enqueue":
            path, created = enqueue(args.manifest, args.outbox)
            print(json.dumps({"recordId": path.stem, "queued": created, "networkUsed": False}, ensure_ascii=False))
        elif args.command == "demo":
            manifest = make_demo(args.work)
            path, _ = enqueue(manifest, args.outbox)
            print(json.dumps({"recordId": path.stem, "simulated": True, "manifest": str(manifest), "networkUsed": False}, ensure_ascii=False))
            if args.sync:
                summary = sync(args.outbox, base_url, token_from_env())
                print(json.dumps(summary))
                return 1 if summary["pending"] or summary["rejected"] or summary["invalidOutbox"] else 0
        elif args.command == "sync":
            summary = sync(args.outbox, base_url, token_from_env(), attempts=args.attempts, timeout=args.timeout,
                           backoff=args.backoff, limit=args.limit)
            print(json.dumps(summary))
            return 1 if summary["pending"] or summary["rejected"] or summary["invalidOutbox"] else 0
        else:
            payload = {"deviceId": safe_id(args.device_id, "deviceId"), "name": text_field(args.name, "name", 128),
                       "state": args.state, "doorClosed": args.door_closed, "carrierSeated": args.carrier_seated,
                       "simulated": args.simulated}
            if args.camera_connected is not None:
                payload["cameraConnected"] = args.camera_connected
            if args.light_controller_connected is not None:
                payload["lightControllerConnected"] = args.light_controller_connected
            status, error = post_json(base_url, "/v1/heartbeats", payload, token_from_env(), 10)
            print(json.dumps({"ok": status is not None and 200 <= status < 300, "status": status, "error": error or None}))
            return 0 if status is not None and 200 <= status < 300 else 1
    except ClientError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

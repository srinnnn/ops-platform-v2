"""Loopback-only synthetic Core subset. Not authenticated; never deploy or use real data.

This is a test double, not a full Core implementation or formal contract freeze.
It provides no API to create tasks or change simulation controls. With no
explicit state file, all state is temporary and disappears on process exit.
"""
import json
import time
import threading
import uuid
import os
import sqlite3
import msvcrt
import argparse
import tempfile
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from jsonschema import Draft202012Validator

SCHEMA = json.loads((Path(__file__).resolve().parent.parent / "backend/docs/execution-envelope.schema.json").read_text(encoding="utf-8"))
VALIDATOR = Draft202012Validator(SCHEMA)

def utc(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")

class SyntheticCore:
    def __init__(self, state_file=None):
        self.lock = threading.RLock()
        self.db = None
        self.failed = False
        self.lock_file = None
        self.revoked = False
        self.empty = False
        self.claimed = False
        self.expires = 0
        self.events = {}
        self.claim_keys = {}
        self.heartbeat_keys = {}
        self.renew_keys = {}
        self.ready = False
        self.state = "CLAIMED"
        self.event_revision = 0
        self.revision = 1
        self.execution_revision = 2
        now = time.time()
        self.assignment = {"protocol_version": "1.1-draft.1", "message_type": "EXECUTION_ASSIGNMENT", "source_application": "ops-p1-data", "task_id": "synthetic-task", "task_type": "synthetic-noop", "brand_id": "synthetic-brand", "application_id": "synthetic-app", "target_account_ref": "synthetic-account", "execution_target": "EMPLOYEE_AGENT", "payload_schema_version": "1.0.0", "payload_ref": "synthetic-payload", "issued_at": utc(now), "expires_at": utc(now + 600), "idempotency_key": "synthetic-task-key", "required_runtime_capabilities": ["synthetic-noop"], "required_agent_version": "1.0.0", "execution_id": "synthetic-execution", "lease_id": "synthetic-lease", "fencing_token": 1}
        VALIDATOR.validate(self.assignment)
        if state_file is not None:
            self._open_state(Path(state_file))

    def _open_state(self, path):
        path = Path(os.path.abspath(path))
        lock_path = str(path) + ".lock"
        for item in (path, Path(lock_path), *path.parents):
            if item.is_symlink() or (item.exists() and getattr(item.lstat(), "st_file_attributes", 0) & 0x400):
                raise ValueError("synthetic state files may not use reparse points")
        if not os.path.exists(lock_path):
            fd, temporary = tempfile.mkstemp(prefix=".mock-core-lock-", dir=path.parent)
            try:
                with os.fdopen(fd, "wb") as file:
                    file.write(b"mock-core-lock-v1")
                    file.flush()
                    os.fsync(file.fileno())
                try:
                    os.rename(temporary, lock_path)
                except FileExistsError:
                    pass
            finally:
                Path(temporary).unlink(missing_ok=True)
        self.lock_file = open(lock_path, "r+b")
        try:
            self.lock_file.seek(0)
            content = self.lock_file.read()
            if content != b"mock-core-lock-v1":
                raise ValueError("unrecognized lock file")
            self.lock_file.seek(0)
            msvcrt.locking(self.lock_file.fileno(), msvcrt.LK_NBLCK, 1)
            if path.exists():
                check = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
                try:
                    marker = check.execute("SELECT marker FROM mock_state WHERE id=1").fetchone()
                finally:
                    check.close()
                if marker != ("synthetic-core-v1",):
                    raise ValueError("refusing to overwrite unrecognized file")
            else:
                fd, temporary = tempfile.mkstemp(prefix=".mock-core-init-", suffix=".db", dir=path.parent)
                os.close(fd)
                try:
                    initial = sqlite3.connect(temporary)
                    try:
                        initial.execute("PRAGMA synchronous=FULL")
                        initial.execute("CREATE TABLE mock_state (id INTEGER PRIMARY KEY, marker TEXT NOT NULL, payload TEXT NOT NULL)")
                        payload = json.dumps({key: getattr(self, key) for key in self._fields()}, sort_keys=True)
                        initial.execute("INSERT INTO mock_state VALUES(1,?,?)", ("synthetic-core-v1", payload))
                        initial.commit()
                    finally:
                        initial.close()
                    os.rename(temporary, path)
                finally:
                    Path(temporary).unlink(missing_ok=True)
            self.db = sqlite3.connect(path, check_same_thread=False)
            self.db.execute("PRAGMA synchronous=FULL")
            self.db.execute("CREATE TABLE IF NOT EXISTS mock_state (id INTEGER PRIMARY KEY, marker TEXT NOT NULL, payload TEXT NOT NULL)")
            row = self.db.execute("SELECT payload FROM mock_state WHERE id=1").fetchone()
            if row:
                data = json.loads(row[0])
                if data.get("assignment", {}).get("task_type") != "synthetic-noop" or data["assignment"].get("payload_ref") != "synthetic-payload":
                    raise ValueError("invalid synthetic state")
                VALIDATOR.validate(data["assignment"])
                for key in self._fields():
                    setattr(self, key, data[key])
            else:
                self._save()
        except BaseException:
            self.close()
            raise

    @staticmethod
    def _fields():
        return ("revoked", "empty", "claimed", "expires", "events", "claim_keys", "heartbeat_keys", "renew_keys", "ready", "state", "event_revision", "revision", "execution_revision", "assignment")

    def _save(self):
        if self.db is not None:
            payload = json.dumps({key: getattr(self, key) for key in self._fields()}, sort_keys=True)
            with self.db:
                self.db.execute("INSERT OR REPLACE INTO mock_state VALUES(1,?,?)", ("synthetic-core-v1", payload))

    def close(self):
        if self.db is not None:
            self.db.close()
            self.db = None
        if self.lock_file is not None:
            if not self.lock_file.closed:
                self.lock_file.seek(0)
                try:
                    msvcrt.locking(self.lock_file.fileno(), msvcrt.LK_UNLCK, 1)
                except OSError:
                    pass
                self.lock_file.close()
            self.lock_file = None

    def handle(self, path, body):
        with self.lock:
            if self.failed:
                raise RuntimeError("synthetic state storage failed; restart required")
            result = self._handle(path, body)
            try:
                self._save()
            except Exception:
                self.failed = True
                raise
            return result

    def _handle(self, path, body):
        with self.lock:
            if self.revoked and not path.endswith("/events"):
                return 403, {"error": {"code": "RESOURCE_REVOKED"}}
            base = "/api/core/v1/automation/"
            if path == base + "resources/synthetic-resource/heartbeats":
                if body.get("resource_generation") != 1 or body.get("runtime_version") != "1.0.0" or not body.get("event_id") or not body.get("observed_at"):
                    return 422, {"error": {"code": "VALIDATION_ERROR"}}
                key = body["event_id"]
                if key in self.heartbeat_keys:
                    old, result = self.heartbeat_keys[key]
                    return (200, result) if old == body else (409, {"error": {"code": "IDEMPOTENCY_CONFLICT"}})
                if body.get("expected_revision") != self.revision:
                    return 409, {"error": {"code": "REVISION_CONFLICT"}}
                self.revision += 1
                self.ready = True
                result = {"resource_id": "synthetic-resource", "resource_generation": 1, "revision": self.revision, "state": "BUSY" if self.claimed else "READY", "received_at": utc(time.time())}
                self.heartbeat_keys[key] = (body, result)
                return 200, result
            if path == base + "resources/synthetic-resource/claims":
                key = body.get("idempotency_key")
                if body.get("resource_generation") != 1 or not isinstance(key, str) or not key:
                    return 422, {"error": {"code": "VALIDATION_ERROR"}}
                if not self.ready:
                    return 409, {"error": {"code": "RESOURCE_NOT_READY"}}
                if self.claimed and self.expires <= time.time():
                    return 503, {"error": {"code": "OUTCOME_UNKNOWN"}}
                if key in self.claim_keys:
                    if self.claim_keys[key][0] != body:
                        return 409, {"error": {"code": "IDEMPOTENCY_CONFLICT"}}
                    return 200, self.claim_keys[key][1]
                if body.get("expected_revision") != self.revision:
                    return 409, {"error": {"code": "REVISION_CONFLICT"}}
                if self.claimed:
                    return 409, {"error": {"code": "LEASE_CONFLICT"}}
                if self.empty:
                    result = {"assignment": None, "resource_revision": self.revision, "execution_revision": None, "lease_expires_at": None}
                else:
                    self.claimed, self.expires = True, time.time() + 60
                    self.revision += 1
                    result = {"assignment": self.assignment.copy(), "resource_revision": self.revision, "execution_revision": self.execution_revision, "lease_expires_at": utc(self.expires)}
                self.claim_keys[key] = (body, result)
                return 200, result
            if path == base + "executions/synthetic-execution/lease-renewals":
                if not self.claimed or self.expires <= time.time():
                    return 503, {"error": {"code": "OUTCOME_UNKNOWN"}}
                if any(body.get(k) != v for k, v in {"resource_id": "synthetic-resource", "resource_generation": 1, "lease_id": "synthetic-lease", "fencing_token": 1}.items()):
                    return 409, {"error": {"code": "STALE_FENCE"}}
                key = body.get("idempotency_key")
                if key in self.renew_keys:
                    old, result = self.renew_keys[key]
                    return (200, result) if old == body else (409, {"error": {"code": "IDEMPOTENCY_CONFLICT"}})
                if body.get("expected_revision") != self.execution_revision or not body.get("idempotency_key"):
                    return 409, {"error": {"code": "REVISION_CONFLICT"}}
                self.execution_revision += 1
                self.expires = time.time() + 60
                result = {"execution_id": "synthetic-execution", "lease_id": "synthetic-lease", "fencing_token": 1, "revision": self.execution_revision, "lease_expires_at": utc(self.expires)}
                self.renew_keys[key] = (body, result)
                return 200, result
            if path == base + "executions/synthetic-execution/events":
                if not self.claimed:
                    return 404, {"error": {"code": "RESOURCE_NOT_FOUND"}}
                if list(VALIDATOR.iter_errors(body)) or body.get("message_type") != "EXECUTION_REPORT":
                    return 422, {"error": {"code": "VALIDATION_ERROR"}}
                if any(body.get(k) != self.assignment[k] for k in ("lease_id", "fencing_token")):
                    return 409, {"error": {"code": "STALE_FENCE"}}
                if any(body.get(k) != v for k, v in self.assignment.items() if k not in ("message_type", "lease_id", "fencing_token")):
                    return 409, {"error": {"code": "ENVELOPE_MISMATCH"}}
                key = body["event_id"]
                if key in self.events:
                    old, receipt = self.events[key]
                    return (200, dict(receipt, duplicate=True)) if old == body else (409, {"error": {"code": "IDEMPOTENCY_CONFLICT"}})
                if body["event_revision"] <= self.event_revision:
                    return 409, {"error": {"code": "REVISION_CONFLICT"}}
                late = self.expires <= time.time() or self.revoked
                transitions = {"CLAIMED": {"RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED", "FAILED", "OUTCOME_UNKNOWN", "CANCELLED"}, "RUNNING": {"UPLOAD_PENDING", "WAITING_FOR_USER", "AUTH_EXPIRED", "FAILED", "OUTCOME_UNKNOWN"}, "UPLOAD_PENDING": {"VALIDATING", "FAILED", "OUTCOME_UNKNOWN"}, "VALIDATING": {"EXECUTION_COMPLETED", "FAILED", "OUTCOME_UNKNOWN"}, "WAITING_FOR_USER": {"RUNNING", "AUTH_EXPIRED", "CANCELLED", "FAILED", "OUTCOME_UNKNOWN"}, "AUTH_EXPIRED": {"WAITING_FOR_USER", "CANCELLED", "OUTCOME_UNKNOWN"}, "CANCEL_REQUESTED": {"CANCELLED", "OUTCOME_UNKNOWN", "CLEANUP_PENDING"}, "CLEANUP_PENDING": {"OUTCOME_UNKNOWN"}}
                if late:
                    if self.state not in {"EXECUTION_COMPLETED", "FAILED", "CANCELLED", "EXPIRED"}:
                        self.state = "OUTCOME_UNKNOWN"
                elif body["status"] not in transitions.get(self.state, set()):
                    return 409, {"error": {"code": "INVALID_STATE_TRANSITION"}}
                else:
                    self.state = body["status"]
                self.event_revision = body["event_revision"]
                self.execution_revision += 1
                receipt = {"receipt_id": uuid.uuid4().hex, "event_id": key, "duplicate": False, "execution_revision": self.execution_revision, "business_validation_required": late or self.state == "EXECUTION_COMPLETED"}
                self.events[key] = (body, receipt)
                return 200, receipt
            return 404, {"error": {"code": "RESOURCE_NOT_FOUND"}}

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 16384:
                raise ValueError("invalid length")
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError("invalid body")
            status, response = self.server.core.handle(self.path, body)
        except (ValueError, UnicodeDecodeError):
            status, response = 400, {"error": {"code": "VALIDATION_ERROR"}}
        data = json.dumps(response).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

def create_server(port=0, state_file=None):
    core = SyntheticCore(state_file)
    try:
        server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    except BaseException:
        core.close()
        raise
    server.core = core
    original_close = server.server_close
    def close():
        original_close()
        core.close()
    server.server_close = close
    return server

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Synthetic loopback-only mock; state is temporary unless explicitly specified")
    parser.add_argument("--state-file", help="dedicated synthetic SQLite state file")
    args = parser.parse_args()
    server = create_server(8765, args.state_file)
    print("Synthetic mock Core: http://127.0.0.1:8765", flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()

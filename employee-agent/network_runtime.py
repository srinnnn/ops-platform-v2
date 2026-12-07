"""Loopback mock runtime. No real identity, authorization or business execution."""
import json
import sqlite3
import urllib.error
import uuid
import msvcrt
import os
import threading
from functools import wraps
from contextlib import contextmanager
from datetime import datetime, timezone

from execution_contract import validate_assignment, make_report, validator
from local_transport import LocalMockTransport
from adapter_contract import OutcomeUnknown
from execution_engine import LocalTask

BASE = "/api/core/v1/automation/"
RESOURCE = "synthetic-resource"
MOCK_RUNTIME_VERSION = "1.0.0"  # Synthetic fixture value, not the product release version.

def serialized(method):
    @wraps(method)
    def wrapper(self, *args, **kwargs):
        with self._mutex:
            return method(self, *args, **kwargs)
    return wrapper

@contextmanager
def database(path):
    db = sqlite3.connect(path)
    try:
        with db:
            yield db
    finally:
        db.close()


class TransportUnavailable(Exception):
    pass


class MockRuntime:
    def __init__(self, origin, path, timeout=3, *, transport=None, resource_id=None, resource_generation=1):
        if (transport is None) != (resource_id is None) or type(resource_generation) is not int or resource_generation < 1:
            raise ValueError("invalid synthetic device setup")
        self.transport = transport if transport is not None else LocalMockTransport(origin, timeout)
        self.resource_id = resource_id if resource_id is not None else RESOURCE
        self.resource_generation = resource_generation
        self.check_heartbeat_identity = transport is not None
        self._mutex = threading.RLock()
        self.path = str(path)
        self.schema = validator()
        self._lock = open(self.path + ".lock", "a+b")
        try:
            if os.fstat(self._lock.fileno()).st_size == 0:
                self._lock.write(b"0")
                self._lock.flush()
            self._lock.seek(0)
            msvcrt.locking(self._lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            self._lock.close()
            raise RuntimeError("another runtime owns this database") from None
        try:
            with database(self.path) as db:
                db.executescript("""CREATE TABLE IF NOT EXISTS pending (id INTEGER PRIMARY KEY CHECK(id=1), kind TEXT NOT NULL, path TEXT NOT NULL, body TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), resource_revision INTEGER NOT NULL, execution_revision INTEGER, assignment TEXT, event_revision INTEGER NOT NULL, blocked INTEGER NOT NULL);
                INSERT OR IGNORE INTO state(id,resource_revision,execution_revision,assignment,event_revision,blocked) VALUES(1,1,NULL,NULL,0,0);""")
                columns = {row[1] for row in db.execute("PRAGMA table_info(state)")}
                if "last_status" not in columns:
                    db.execute("ALTER TABLE state ADD COLUMN last_status TEXT")
                if "lease_expires_at" not in columns:
                    db.execute("ALTER TABLE state ADD COLUMN lease_expires_at TEXT")
                db.execute("UPDATE state SET blocked=1,last_status='OUTCOME_UNKNOWN' WHERE last_status IN ('RUNNING','UPLOAD_PENDING','VALIDATING')")
                pending = db.execute("SELECT kind,body FROM pending WHERE id=1").fetchone()
                if pending and pending[0] == "report":
                    try:
                        pending_status = json.loads(pending[1]).get("status")
                    except (ValueError, AttributeError):
                        pending_status = "RUNNING"
                    if pending_status in ("RUNNING", "UPLOAD_PENDING", "VALIDATING"):
                        db.execute("UPDATE state SET blocked=1,last_status='OUTCOME_UNKNOWN' WHERE id=1")
        except BaseException:
            self.close()
            raise

    def close(self):
        with self._mutex:
            if not self._lock.closed:
                self._lock.seek(0)
                msvcrt.locking(self._lock.fileno(), msvcrt.LK_UNLCK, 1)
                self._lock.close()

    def _ensure_open(self):
        if self._lock.closed:
            raise RuntimeError("runtime is closed")

    def _state(self):
        self._ensure_open()
        with database(self.path) as db:
            return db.execute("SELECT resource_revision,execution_revision,assignment,event_revision,blocked FROM state WHERE id=1").fetchone()

    @serialized
    def status(self):
        self._ensure_open()
        with database(self.path) as db:
            raw, last, blocked = db.execute("SELECT assignment,last_status,blocked FROM state WHERE id=1").fetchone()
            pending = db.execute("SELECT kind,path,body FROM pending WHERE id=1").fetchone()
            return {"assignment": json.loads(raw) if raw else None, "last_status": last,
                    "blocked": bool(blocked), "pending": {"kind": pending[0], "path": pending[1], "body": json.loads(pending[2])} if pending else None}

    @serialized
    def lease_usable(self):
        self._ensure_open()
        with database(self.path) as db:
            expiry, blocked, last = db.execute("SELECT lease_expires_at,blocked,last_status FROM state WHERE id=1").fetchone()
            pending = db.execute("SELECT 1 FROM pending WHERE id=1").fetchone()
            if blocked or pending or not expiry or last not in ("CLAIMED", "WAITING_FOR_USER", "RUNNING", "UPLOAD_PENDING", "VALIDATING"):
                return False
            try:
                return datetime.fromisoformat(expiry.replace("Z", "+00:00")) > datetime.now(timezone.utc)
            except (ValueError, TypeError):
                return False

    @serialized
    def local_task(self):
        state = self.status()
        assignment = state["assignment"]
        if state["blocked"] or not assignment or assignment.get("task_type") != "synthetic-noop" or assignment.get("payload_ref") != "synthetic-payload":
            raise OutcomeUnknown("no supported synthetic task")
        return LocalTask(kind="noop")

    def _send(self, kind, path, body):
        with self._mutex:
            return self._send_locked(kind, path, body)

    def _send_locked(self, kind, path, body):
        self._ensure_open()
        with database(self.path) as db:
            if db.execute("SELECT 1 FROM pending").fetchone():
                raise OutcomeUnknown("pending request must be resolved first")
            if db.execute("SELECT blocked FROM state WHERE id=1").fetchone()[0]:
                raise OutcomeUnknown("execution requires reconciliation")
            db.execute("INSERT INTO pending VALUES(1,?,?,?)", (kind, path, json.dumps(body, sort_keys=True)))
        return self.resume()

    def resume(self):
        with self._mutex:
            return self._resume_locked()

    def _resume_locked(self):
        self._ensure_open()
        with database(self.path) as db:
            if db.execute("SELECT blocked FROM state WHERE id=1").fetchone()[0]:
                raise OutcomeUnknown("execution requires reconciliation")
            row = db.execute("SELECT kind,path,body FROM pending WHERE id=1").fetchone()
        if not row:
            return None
        kind, path, serialized = row
        body = json.loads(serialized)
        try:
            result = self.transport.post(path, body)
        except urllib.error.HTTPError as exc:
            if exc.code >= 500:
                with database(self.path) as db:
                    db.execute("UPDATE state SET blocked=1 WHERE id=1")
                raise OutcomeUnknown("server outcome requires reconciliation") from exc
            with database(self.path) as db:
                db.execute("UPDATE state SET blocked=1 WHERE id=1")
            raise OutcomeUnknown("request rejected; reconciliation required") from exc
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as exc:
            raise TransportUnavailable("mock endpoint unavailable; original request retained") from exc
        except (ValueError, UnicodeError) as exc:
            with database(self.path) as db:
                db.execute("UPDATE state SET blocked=1 WHERE id=1")
            raise OutcomeUnknown("invalid server response; reconciliation required") from exc
        try:
            self._validate_response(kind, result, body)
        except Exception as exc:
            with database(self.path) as db:
                db.execute("UPDATE state SET blocked=1 WHERE id=1")
            raise OutcomeUnknown("invalid server response; reconciliation required") from exc
        with database(self.path) as db:
            if kind == "heartbeat":
                db.execute("UPDATE state SET resource_revision=? WHERE id=1", (result["revision"],))
            elif kind == "claim":
                assignment = result["assignment"]
                if assignment is not None:
                    validate_assignment(assignment, self.schema, agent_version=MOCK_RUNTIME_VERSION)
                    if assignment["task_type"] != "synthetic-noop" or assignment["payload_ref"] != "synthetic-payload":
                        db.execute("UPDATE state SET blocked=1 WHERE id=1")
                        db.commit()
                        raise OutcomeUnknown("unsupported assignment")
                db.execute("UPDATE state SET resource_revision=?, execution_revision=?, assignment=?, last_status=?,lease_expires_at=? WHERE id=1", (result["resource_revision"], result["execution_revision"], json.dumps(assignment) if assignment else None, "CLAIMED" if assignment else None, result["lease_expires_at"]))
            elif kind == "renew":
                db.execute("UPDATE state SET execution_revision=?,lease_expires_at=? WHERE id=1", (result["revision"], result["lease_expires_at"]))
            elif kind == "report":
                db.execute("UPDATE state SET execution_revision=?,event_revision=?,blocked=?,last_status=? WHERE id=1", (result["execution_revision"], body["event_revision"], int(body["status"] == "OUTCOME_UNKNOWN" or result.get("business_validation_required", False)), "OUTCOME_UNKNOWN" if result.get("business_validation_required", False) else body["status"]))
            removed = db.execute("DELETE FROM pending WHERE id=1 AND kind=? AND path=? AND body=?", (kind, path, serialized)).rowcount
            if removed != 1:
                raise OutcomeUnknown("pending request changed; reconciliation required")
        return result

    def _validate_response(self, kind, result, body):
        def require(ok):
            if not ok:
                raise ValueError("invalid response field")
        def valid_expiry(value):
            if not isinstance(value, str) or not value.endswith("Z"):
                raise ValueError("invalid lease expiration")
            expiry = datetime.fromisoformat(value.replace("Z", "+00:00"))
            require(expiry > datetime.now(timezone.utc))
        if not isinstance(result, dict):
            raise ValueError("response must be an object")
        if kind == "heartbeat":
            require(type(result["revision"]) is int and result["revision"] > 0)
            if self.check_heartbeat_identity:
                require(result.get("resource_id") == self.resource_id)
                require(result.get("resource_generation") == self.resource_generation)
        elif kind == "claim":
            require(type(result["resource_revision"]) is int and result["resource_revision"] > 0)
            assignment = result["assignment"]
            if assignment is not None:
                require(type(result["execution_revision"]) is int and result["execution_revision"] > 0)
                valid_expiry(result["lease_expires_at"])
                validate_assignment(assignment, self.schema, agent_version=MOCK_RUNTIME_VERSION)
                if assignment["task_type"] != "synthetic-noop" or assignment["payload_ref"] != "synthetic-payload":
                    raise ValueError("unsupported assignment")
            else:
                require(result["execution_revision"] is None)
                require(result["lease_expires_at"] is None)
        elif kind == "renew":
            require(type(result["revision"]) is int and result["revision"] > 0)
            for field in ("lease_id", "fencing_token"):
                require(result[field] == body[field])
            with database(self.path) as db:
                assignment = json.loads(db.execute("SELECT assignment FROM state WHERE id=1").fetchone()[0])
            require(result["execution_id"] == assignment["execution_id"])
            valid_expiry(result["lease_expires_at"])
        elif kind == "report":
            require(type(result["execution_revision"]) is int and result["execution_revision"] > 0)
            require(type(result["business_validation_required"]) is bool)
            require(result["event_id"] == body["event_id"])
            require(isinstance(result["receipt_id"], str) and bool(result["receipt_id"]))
        else:
            raise ValueError("unsupported response")

    @serialized
    def heartbeat(self):
        rev, _, _, _, _ = self._state()
        return self._send("heartbeat", BASE + "resources/" + self.resource_id + "/heartbeats", {"resource_generation": self.resource_generation, "expected_revision": rev, "event_id": uuid.uuid4().hex, "runtime_version": MOCK_RUNTIME_VERSION, "observed_at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")})

    @serialized
    def claim(self):
        rev, _, _, _, _ = self._state()
        return self._send("claim", BASE + "resources/" + self.resource_id + "/claims", {"resource_generation": self.resource_generation, "expected_revision": rev, "idempotency_key": uuid.uuid4().hex})

    @serialized
    def renew(self):
        _, revision, raw, _, _ = self._state()
        if not raw:
            raise ValueError("no assignment")
        a = json.loads(raw)
        return self._send("renew", BASE + "executions/" + a["execution_id"] + "/lease-renewals", {"resource_id": self.resource_id, "resource_generation": self.resource_generation, "lease_id": a["lease_id"], "fencing_token": a["fencing_token"], "expected_revision": revision, "idempotency_key": uuid.uuid4().hex})

    @serialized
    def report(self, status, progress=0, result_ref=None, error_code=None):
        _, _, raw, rev, _ = self._state()
        if not raw:
            raise ValueError("no assignment")
        a = json.loads(raw)
        if result_ref not in (None, "synthetic-result"):
            raise ValueError("only the synthetic result is permitted")
        if error_code not in (None, "AUTH_EXPIRED", "SYNTHETIC_ERROR"):
            raise ValueError("only synthetic error codes are permitted")
        report = make_report(a, self.schema, uuid.uuid4().hex, rev + 1, status, progress, error_code=error_code, result_ref=result_ref)
        return self._send("report", BASE + "executions/" + a["execution_id"] + "/events", report)

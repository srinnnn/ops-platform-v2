"""Auditable, resumable calls that require an explicitly provisioned Core delegate."""

from __future__ import annotations

import hashlib
import json
import sqlite3
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Callable

import httpx

from .boundary import Actor, CORE_PREFIX, ID

Sender = Callable[..., httpx.Response]


class CoreWork:
    """Persist receipts without persisting session cookies or service credentials.

    A sender is bound to one trusted actor and supplied by the integration host.
    In its absence stages stay waiting. An interrupted submission is never sent
    again automatically, since its effect may already have committed.
    """

    def __init__(self, path: Path, actor: Actor, sender: Sender | None = None):
        self.path, self.actor, self.sender = path, actor, sender
        with closing(self._connect()) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS core_work (
                key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL,
                reference TEXT, request_id TEXT, payload_json TEXT NOT NULL
            )""")

    def _connect(self):
        return sqlite3.connect(self.path, timeout=5)

    def _scope(self):
        return {"brand_id": self.actor.brand_id, "module_id": "P1",
                "application_id": self.actor.application_id}

    def _key(self, stage, task_id):
        if not ID.fullmatch(task_id):
            raise ValueError("Expected a trusted P1 task ID")
        return hashlib.sha256(json.dumps([self.actor.employee_id, self._scope(), stage, task_id],
                                         sort_keys=True).encode()).hexdigest()

    def _update(self, key, state, reference=None, request_id=None):
        with closing(self._connect()) as db, db:
            db.execute("""UPDATE core_work SET state=?, reference=COALESCE(?,reference),
                          request_id=COALESCE(?,request_id) WHERE key=?""",
                       (state, reference, request_id, key))
        return {"state": state, "reference": reference, "request_id": request_id}

    def _submit(self, key, path, body, statuses, ref_field, state_for):
        encoded = json.dumps(body, sort_keys=True, allow_nan=False)
        fingerprint = hashlib.sha256(encoded.encode()).hexdigest()
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("INSERT OR IGNORE INTO core_work VALUES (?,?,?,NULL,NULL,?)",
                       (key, fingerprint, "WAITING_FOR_DELEGATION", encoded))
            previous, state, reference, request_id, stored = db.execute(
                "SELECT fingerprint,state,reference,request_id,payload_json FROM core_work WHERE key=?", (key,),
            ).fetchone()
            if previous != fingerprint or (path == "/audit-events" and stored != encoded):
                # Pending pre-upgrade events already have a durable payload. Only
                # accept the exact legacy encoding; never change a submitted event.
                legacy = {**body, "duration_ms": 0}
                legacy_json = json.dumps(legacy, sort_keys=True, allow_nan=False)
                if (path != "/audit-events" or body.get("event_type") != "REPORT_COMPLETED"
                        or body.get("duration_ms") is not None
                        or previous != hashlib.sha256(legacy_json.encode()).hexdigest()
                        or stored != legacy_json):
                    raise ValueError("Core work payload changed for an existing stage")
                body = legacy
            if self.sender is None or state != "WAITING_FOR_DELEGATION":
                return {"state": "UNKNOWN" if state == "SUBMITTING" else state,
                        "reference": reference, "request_id": request_id}
            db.execute("UPDATE core_work SET state='SUBMITTING' WHERE key=?", (key,))
        try:
            response = self.sender("POST", CORE_PREFIX + path, json=body, headers={"Idempotency-Key": key})
            request_id = response.headers.get("X-Request-ID")
            if request_id and not ID.fullmatch(request_id):
                request_id = None
            payload = response.json()
            if response.status_code not in statuses:
                error = payload.get("error", {})
                state = "REJECTED" if error.get("outcome") == "NOT_APPLIED" else "UNKNOWN"
                return self._update(key, state, request_id=request_id)
            reference = payload.get(ref_field)
            if not isinstance(reference, str) or not ID.fullmatch(reference):
                raise ValueError("Core receipt has no usable ID")
            if path == "/audit-events" and payload.get("event_id") != key:
                raise ValueError("Core receipt does not identify the submitted event")
            return self._update(key, state_for(payload), reference, request_id)
        except (httpx.HTTPError, ValueError, AttributeError):
            return self._update(key, "UNKNOWN")

    def audit_completed(self, task_id: str, occurred_at: str):
        key = self._key("audit.report-completed", task_id)
        return self._submit(key, "/audit-events", {
            **self._scope(), "event_id": key, "event_type": "REPORT_COMPLETED",
            "occurred_at": occurred_at, "actor_id": self.actor.employee_id,
            "action": "execute", "resource_type": "report", "resource_id": task_id,
            "task_id": task_id, "correlation_id": task_id, "status": "success",
            "duration_ms": None, "error_code": None, "error_summary": None,
            "source_application": "ops-p1-data", "event_schema_version": 1,
        }, {200, 202}, "receipt_id", lambda _: "RECORDED")

    def flush_report_audit(self, task_id: str):
        key = self._key("audit.report-completed", task_id)
        with closing(self._connect()) as db:
            row = db.execute("SELECT payload_json FROM core_work WHERE key=?", (key,)).fetchone()
        if not row:
            raise LookupError("No queued P1 audit event")
        event = json.loads(row[0])
        if not isinstance(event, dict) or not isinstance(event.get("occurred_at"), str) or not event["occurred_at"]:
            raise ValueError("Invalid queued P1 audit event")
        # Reconstruct the trusted scope and compare against both stored bytes
        # and fingerprint inside _submit before accepting a queued event.
        return self.audit_completed(task_id, event["occurred_at"])

    def write_warehouse(self, task_id: str, dataset_id: str, schema: str, batch_id: str,
                        validated_ref: str, sha256: str):
        key = self._key("warehouse." + dataset_id + "." + batch_id, task_id)
        if (not all(ID.fullmatch(v) for v in (dataset_id, schema, batch_id, validated_ref))
                or len(sha256) != 64 or any(c not in "0123456789abcdef" for c in sha256)):
            raise ValueError("Expected validated warehouse data reference and SHA256")
        return self._submit(key, "/warehouse/write-requests", {
            **self._scope(), "dataset_id": dataset_id, "schema_version": schema, "batch_id": batch_id,
            "task_id": task_id, "validated_data_ref": validated_ref, "sha256": sha256,
        }, {202}, "operation_id", self._warehouse_state)

    @staticmethod
    def _warehouse_state(payload):
        if payload.get("state") == "COMMITTED" and payload.get("readback_ref"):
            return "COMMITTED"
        return payload["state"] if payload.get("state") in {"UNKNOWN", "ACCEPTED", "FAILED"} else "UNKNOWN"

    def readback_warehouse(self, task_id: str, dataset_id: str, batch_id: str):
        key = self._key("warehouse." + dataset_id + "." + batch_id, task_id)
        with closing(self._connect()) as db:
            row = db.execute("SELECT state,reference,request_id FROM core_work WHERE key=?", (key,)).fetchone()
        if not row:
            raise LookupError("No prior Core warehouse submission")
        state, reference, request_id = row
        if not reference or self.sender is None or state == "COMMITTED":
            return {"state": "UNKNOWN" if state == "SUBMITTING" else state,
                    "reference": reference, "request_id": request_id}
        response = self.sender("GET", CORE_PREFIX + f"/warehouse/write-requests/{reference}",
                               params={"brand_id": self.actor.brand_id})
        if response.status_code != 200:
            return {"state": state, "reference": reference, "request_id": request_id}
        payload = response.json()
        if payload.get("operation_id") != reference or payload.get("batch_id") != batch_id:
            raise ValueError("Core warehouse readback does not match the original operation")
        return self._update(key, self._warehouse_state(payload), reference, response.headers.get("X-Request-ID"))

    def dispatch(self, task_id: str, payload_ref: str, account_ref: str, target: str,
                 issued_at: datetime, runtime_version: str):
        if target not in {"EMPLOYEE_AGENT", "SERVER_WORKER"}:
            raise ValueError("Execution target is outside approved P1 modes")
        if not all(ID.fullmatch(v) for v in (payload_ref, account_ref, runtime_version)):
            raise ValueError("Expected trusted payload, account and runtime references")
        key = self._key("execution." + target, task_id)
        version_field = "required_agent_version" if target == "EMPLOYEE_AGENT" else "required_worker_version"
        issued = issued_at.astimezone(UTC)
        return self._submit(key, "/automation/executions", {
            "protocol_version": "1.1-draft.1", "message_type": "EXECUTION_REQUEST",
            "source_application": "ops-p1-data", "task_id": task_id, "task_type": "report",
            "brand_id": self.actor.brand_id, "application_id": self.actor.application_id,
            "target_account_ref": account_ref, "execution_target": target,
            "payload_schema_version": "1.0.0", "payload_ref": payload_ref,
            "issued_at": issued.isoformat(timespec="microseconds").replace("+00:00", "Z"),
            "expires_at": (issued + timedelta(minutes=10)).isoformat(timespec="microseconds").replace("+00:00", "Z"),
            "idempotency_key": key, "required_runtime_capabilities": ["report"],
            version_field: runtime_version,
        }, {202}, "execution_id", lambda _: "QUEUED")

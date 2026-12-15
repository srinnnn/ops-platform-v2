import hashlib
import json
import sqlite3

import httpx
import pytest

from p1_platform.boundary import Actor
from p1_platform.core_work import CoreWork


@pytest.mark.parametrize("legacy", [False, True])
def test_report_audit_preserves_exact_pending_duration(tmp_path, legacy):
    path = tmp_path / "audit.sqlite3"
    actor = Actor("owner", "shop", "report")
    at = "2026-12-12T01:00:00Z"
    CoreWork(path, actor).audit_completed("report1", at)
    with sqlite3.connect(path) as db:
        event = json.loads(db.execute("SELECT payload_json FROM core_work").fetchone()[0])
        assert event["duration_ms"] is None
        if legacy:
            event["duration_ms"] = 0
            raw = json.dumps(event, sort_keys=True)
            db.execute("UPDATE core_work SET payload_json=?,fingerprint=?", (raw, hashlib.sha256(raw.encode()).hexdigest()))
    calls = []

    def sender(*args, **kwargs):
        calls.append(kwargs["json"])
        return httpx.Response(202, json={"event_id": event["event_id"], "receipt_id": "receipt"})

    work = CoreWork(path, actor, sender)
    for _ in range(2):
        assert work.audit_completed("report1", at)["state"] == "RECORDED"
    assert calls == [event]
    with pytest.raises(ValueError):
        work.audit_completed("report1", "2026-12-12T01:01:00Z")


@pytest.mark.parametrize("legacy", [False, True])
def test_flush_report_audit_after_restart(tmp_path, legacy):
    path = tmp_path / "queue.sqlite3"
    actor = Actor("owner", "shop", "report")
    CoreWork(path, actor).audit_completed("task", "2026-12-12T01:00:00Z")
    with sqlite3.connect(path) as db:
        event = json.loads(db.execute("SELECT payload_json FROM core_work").fetchone()[0])
        if legacy:
            event["duration_ms"] = 0
            raw = json.dumps(event, sort_keys=True)
            db.execute("UPDATE core_work SET payload_json=?,fingerprint=?", (raw, hashlib.sha256(raw.encode()).hexdigest()))
    calls = []

    def sender(method, url, *, json, headers):
        assert (method, url) == ("POST", "/api/core/v1/audit-events")
        assert headers["Idempotency-Key"] == event["event_id"]
        calls.append(json)
        return httpx.Response(200, json={"event_id": event["event_id"], "duplicate": True, "receipt_id": "original"})

    for other in [Actor("other", "shop", "report"), Actor("owner", "other", "report"), Actor("owner", "shop", "other")]:
        with pytest.raises(LookupError):
            CoreWork(path, other, sender).flush_report_audit("task")
    for _ in range(2):
        result = CoreWork(path, actor, sender).flush_report_audit("task")
        assert (result["state"], result["reference"]) == ("RECORDED", "original")
    assert calls == [event]


def test_flush_rejects_misplaced_payload_even_with_valid_digest(tmp_path):
    path = tmp_path / "queue.sqlite3"
    actor = Actor("owner", "shop", "report")
    CoreWork(path, actor).audit_completed("task", "2026-12-12T01:00:00Z")
    with sqlite3.connect(path) as db:
        event = json.loads(db.execute("SELECT payload_json FROM core_work").fetchone()[0])
        event["brand_id"] = "other"
        raw = json.dumps(event, sort_keys=True)
        db.execute("UPDATE core_work SET payload_json=?,fingerprint=?", (raw, hashlib.sha256(raw.encode()).hexdigest()))
    with pytest.raises(ValueError):
        CoreWork(path, actor, lambda *a, **kw: pytest.fail("wrong brand submitted")).flush_report_audit("task")


@pytest.mark.parametrize("reply", ["timeout", "missing", "unrelated", "unidentified"])
def test_unconfirmed_flush_never_replays(tmp_path, reply):
    path = tmp_path / "queue.sqlite3"
    actor = Actor("owner", "shop", "report")
    CoreWork(path, actor).audit_completed("task", "2026-12-12T01:00:00Z")
    calls = []

    def sender(*args, **kwargs):
        calls.append(kwargs["json"])
        if reply == "timeout":
            raise httpx.ReadTimeout("fixture")
        responses = {"missing": {}, "unrelated": {"event_id": "other", "receipt_id": "wrong"},
                     "unidentified": {"receipt_id": "unidentified"}}
        return httpx.Response(202, json=responses[reply])

    for _ in range(2):
        assert CoreWork(path, actor, sender).flush_report_audit("task")["state"] == "UNKNOWN"
    assert len(calls) == 1

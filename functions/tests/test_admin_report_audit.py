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
        return httpx.Response(202, json={"receipt_id": "receipt"})

    work = CoreWork(path, actor, sender)
    for _ in range(2):
        assert work.audit_completed("report1", at)["state"] == "RECORDED"
    assert calls == [event]
    with pytest.raises(ValueError):
        work.audit_completed("report1", "2026-12-12T01:01:00Z")

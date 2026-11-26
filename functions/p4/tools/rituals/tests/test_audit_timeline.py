import json
import uuid
from pathlib import Path

import pytest

from rituals_audit.verify_export import verify_export
from test_native import call, imported_pdf, native


def event(native, kind, before=None, after=None, **context):
    identifier = str(uuid.uuid4())
    return native.handle({"id": identifier, "op": "queue_event", "context": {
        "session_id": "review-session", "batch_id": "TEST-audit", "client_at": 1790000000123, **context},
        "payload": {"event_id": identifier, "event_type": kind, "phase": "changed", "before": before, "after": after}})


def test_changes_persist_without_submitting_standard_or_closing_panel(native):
    event(native, "row.price_changed", "290", "291", document_sha256="a"*64, page=14, code="1122506")
    records = call(native, "audit_query", {"filters": {"session_id": "review-session", "batch_id": "TEST-audit"}})
    assert len(records["events"]) == 1
    row = records["events"][0]
    assert row["payload"]["before"] == "290" and row["payload"]["after"] == "291"
    assert row["context"]["device_id"] == "device-test"
    assert row["context"]["page"] == 14 and row["actor"]
    assert isinstance(row["at_ms"], int) and row["context"]["client_at"] == 1790000000123
    exported = call(native, "audit_export", {"filters": {"batch_id": "TEST-audit"}})
    assert verify_export(json.loads(Path(exported["path"]).read_bytes()))["valid"]
    kinds = [r[0] for r in native.audit.db.execute("SELECT kind FROM events")]
    assert "audit.timeline_viewed" in kinds and "audit.timeline_exported" in kinds


def test_requested_success_failure_and_context_on_source_reads(native):
    digest = imported_pdf(native)
    call(native, "pdf_page", {"document_sha256": digest, "page": 2})
    with pytest.raises(ValueError): call(native, "pdf_page", {"document_sha256": digest, "page": 0})
    records = call(native, "audit_query", {"filters": {"document_sha256": digest}})["events"]
    assert {"requested", "succeeded", "failed"} <= {r["phase"] for r in records}
    assert any(r["context"].get("page") == 2 for r in records)


def test_pagination_keeps_a_stable_snapshot_and_filters_time(native):
    for n in range(9): event(native, "row.changed", n, n+1)
    page = call(native, "audit_query", {"filters": {"session_id": "review-session"}, "limit": 3})
    event(native, "row.changed", 9, 10)
    all_events = page["events"][:]
    while page["events"]:
        page = call(native, "audit_query", {"filters": {"session_id": "review-session"}, "limit": 3,
            "before_seq": page["next_before_seq"], "snapshot_seq": page["snapshot_seq"]})
        all_events.extend(page["events"])
    assert len(all_events) == len({e["seq"] for e in all_events}) == 9
    at = all_events[0]["at_ms"]
    timed = call(native, "audit_query", {"filters": {"session_id": "review-session", "from_ms": at, "to_ms": at}})
    assert all(r["at_ms"] == at for r in timed["events"])
    for filters in ({"from_ms": 2, "to_ms": 1}, {"from_ms": float("nan")}, {"unknown": "x"}):
        with pytest.raises(ValueError): call(native, "audit_query", {"filters": filters})


def test_retry_is_idempotent_and_failed_write_has_no_success_receipt(native, monkeypatch):
    identifier = str(uuid.uuid4())
    message = {"id": identifier, "op": "queue_event", "payload": {"event_id": identifier, "event_type": "page.confirmed"},
               "context": {"session_id": "same", "client_at": 123}}
    first = native.handle(message); second = native.handle(message)
    assert first["sequence"] == second["sequence"]
    original = native.audit.append
    def broken(*args, **kwargs): raise OSError("disk full")
    monkeypatch.setattr(native.audit, "append", broken)
    with pytest.raises(OSError): event(native, "row.changed", 1, 2)
    monkeypatch.setattr(native.audit, "append", original)
    assert native.audit.check()["valid"]


def test_historical_standard_and_run_can_be_read_after_new_version(native):
    digest = imported_pdf(native)
    candidate = call(native, "pdf_select_pages", {"document_sha256": digest, "range": "2"})["candidates"][0]
    row = {"code": "00765432", "name": "Gift", "specification": "single", "price_minor": 1990,
           "channels": ["mini_program"], "source_regions": candidate["regions"], "confirmation_note": "Checked PDF"}
    request = {"batch_id": "TEST-history", "documents": [digest], "selected_pages": {digest: [2]},
               "scope_attested": {digest: True}, "page_reviews": {digest: [2]}, "page_notes": {digest: {}}, "rows": [row], "excluded_codes": {}}
    first = call(native, "confirm_standard", request)
    run = call(native, "inspect_batch", {"standard_id": first["standard_id"], "captures": []})
    second = call(native, "confirm_standard", request)
    assert first["standard_id"] != second["standard_id"]
    records = call(native, "audit_query", {"filters": {"standard_id": first["standard_id"]}})
    assert any(e["context"].get("run_id") == run["run_id"] for e in records["events"])
    assert len(records["versions"]) == 2
    assert call(native, "audit_run", {"run_id": run["run_id"]})["standard_id"] == first["standard_id"]
    assert call(native, "export_batch", {"run_id": run["run_id"]})["chain_valid"]

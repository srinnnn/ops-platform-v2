import hashlib
import json
import sqlite3

import pytest

from rituals_audit.local_audit import LocalAudit
from rituals_audit.workspace import Workspaces
from rituals_audit.maintenance import inspect_home, backup_home


def save(store, record, batch):
    return store.save({"work_id": record["work_id"], "expected_revision": record["revision"],
                       "data": {"schema_version": 1, "batch": batch, "bulkDraft": {"mini": True, "drafts": {"00123456": {"amount": "19.90"}}}}})


def test_work_survives_restart_and_new_batch_preserves_previous(tmp_path):
    audit = LocalAudit(tmp_path); store = Workspaces(audit)
    first = save(store, store.load(), "TEST-resume")
    audit.close()
    audit = LocalAudit(tmp_path); store = Workspaces(audit)
    assert store.load()["data"] == first["data"]
    second = store.start({"work_id": first["work_id"], "expected_revision": first["revision"]})
    assert second["data"] == {} and second["previous"]["batch"] == "TEST-resume"
    restored = store.start({"work_id": second["work_id"], "expected_revision": second["revision"], "target_id": first["work_id"]})
    assert restored["data"] == first["data"]
    # A stale window cannot overwrite a restored draft after a round trip.
    with pytest.raises(ValueError, match="WORKSPACE_CONFLICT"):
        save(store, first, "stale")
    assert audit.check()["valid"]
    audit.close()


def test_concurrent_windows_and_lost_receipt(tmp_path):
    audit = LocalAudit(tmp_path); store = Workspaces(audit)
    first = store.load(); current = save(store, first, "first")
    assert save(store, first, "first")["revision"] == current["revision"]
    other_audit = LocalAudit(tmp_path); other = Workspaces(other_audit)
    with pytest.raises(ValueError, match="WORKSPACE_CONFLICT"):
        save(other, first, "overwrite")
    assert other.load()["data"]["batch"] == "first"
    with pytest.raises(ValueError, match="INVALID_WORKSPACE_DATA"):
        store.save({"work_id": current["work_id"], "expected_revision": current["revision"], "data": {"schema_version": 1, "unexpected": True}})
    other_audit.close(); audit.close()


def test_status_does_not_create_empty_history_and_detects_tampering(tmp_path):
    home = tmp_path/"missing"
    assert inspect_home(home)["reason"] == "AUDIT_DATABASE_NOT_FOUND"
    assert not home.exists()
    audit = LocalAudit(home); audit.append("test.event", {"value": 1}); audit.close()
    assert inspect_home(home)["valid"]
    db = sqlite3.connect(home/"audit.sqlite3")
    db.execute("DROP TRIGGER events_no_update")
    db.execute("UPDATE events SET payload='{}'"); db.commit(); db.close()
    assert inspect_home(home)["reason"] == "LOCAL_AUDIT_CHAIN_INVALID"


def test_consistent_backup_restores_work_pdf_and_history(tmp_path):
    home = tmp_path/"home"; destination = tmp_path/"backup"
    audit = LocalAudit(home); store = Workspaces(audit)
    first = save(store, store.load(), "BACKUP")
    raw = b"synthetic PDF evidence"; digest = hashlib.sha256(raw).hexdigest()
    (home/"evidence").mkdir(); (home/"evidence"/(digest+".pdf")).write_bytes(raw)
    manifest = {"source_digests": [digest], "selected_pages": {digest: [1]}}
    audit.put_standard("BACKUP", {"rows": []}, manifest)
    (home/"exports").mkdir(); (home/"exports"/"saved.csv").write_text("saved")
    audit.close()
    result = backup_home(home, destination)
    assert result["valid"] and inspect_home(destination)["pdf_count"] == 1
    restored = LocalAudit(destination)
    assert Workspaces(restored).load()["data"] == first["data"]
    assert (destination/"exports"/"saved.csv").read_text() == "saved"
    backup_manifest = json.loads((destination/"backup-manifest.json").read_text(encoding="utf-8"))
    assert all(hashlib.sha256((destination/name).read_bytes()).hexdigest() == digest
               for name,digest in backup_manifest["files"].items() if name != "audit.sqlite3")
    restored.close()
    with pytest.raises(FileExistsError): backup_home(home, destination)
    (home/"evidence"/(digest+".pdf")).unlink()
    assert inspect_home(home)["reason"] == "LOCAL_EVIDENCE_MISSING"

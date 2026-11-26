from contextlib import closing
from hashlib import sha256
import json

import httpx
import pytest

from p4.core_service_files import CoreServiceFileTransport
from p4.file_archive import TaskFileArchive
from p4.platform import Store, digest
from p4.validation.import_biore_workspace import records, transfer
from p4.validation.inventory_biore_workspace import open_workspace
from p4.web_authority import APP, BRAND
from p4.web_workspace import BASE, CoreWorkspace


@pytest.fixture
def legacy_db(tmp_path):
    store = Store(tmp_path)
    with closing(store.db) as db:
        db.executescript("""
            CREATE TABLE web_uploads(id TEXT PRIMARY KEY, owner TEXT, info TEXT, blob BLOB);
            CREATE TABLE web_manifests(id TEXT PRIMARY KEY, owner TEXT, upload_id TEXT, standard TEXT, plan TEXT);
            CREATE TABLE web_results(task_id TEXT PRIMARY KEY, result_id TEXT, body TEXT, receipt TEXT);
        """)
        task = store.create("employee-fixture", "upload-key", {
            "tool": "biore", "brand_id": BRAND, "application_id": APP, "operation": "review",
            "workspace_storage": "core", "shop_id": "",
            "source": {"name": "example.xlsx", "size": 120, "sha256": "a" * 64},
        }, state="AWAITING_UPLOAD")
    return tmp_path / "tasks.sqlite", task


def test_import_preserves_task_and_replays_without_duplicates(legacy_db):
    db, old_task = legacy_db
    fingerprint = sha256(db.read_bytes()).hexdigest()
    assert transfer(db) == {"eligible": 1, "imported": 0, "mode": "plan"}
    collection = "/api/core/v1/" + BASE
    saved = {}

    def request(req):
        assert req.url.path.startswith(collection)
        assert req.headers["authorization"] == "Bearer fixture-token"
        if req.method == "POST":
            record = json.loads(req.content)
            key = record["task_id"]
            saved.setdefault(key, {**record, "revision": 1})
            return httpx.Response(200, json=saved[key])
        if req.url.path == collection:
            items = [{key: value for key, value in document.items() if key != "payload"} for document in saved.values()]
            return httpx.Response(200, json={"items": items, "next_cursor": None})
        key = req.url.path.rsplit("/", 1)[-1]
        return httpx.Response(200, json=saved[key]) if key in saved else httpx.Response(404)

    service = CoreServiceFileTransport(
        "https://core.example.test", lambda: "fixture-archive-token", http_transport=httpx.MockTransport(request)
    )
    try:
        workspace = CoreWorkspace(service, workload_bearer=lambda: "fixture-token")
        expected = {"eligible": 1, "verified_in_core": 1, "mode": "apply"}
        assert transfer(db, workspace=workspace) == expected
        assert transfer(db, workspace=workspace) == expected
        [record] = saved.values()
        assert record["idempotency_key"] == "upload-key"
        assert record["payload"]["task"] == {key: value for key, value in old_task.items() if key != "revision"}
        record["payload"]["task"]["state"] = "PREPARED"
        with pytest.raises(ValueError, match="LEGACY_CORE_TASK_CONFLICT"):
            transfer(db, workspace=workspace)
        assert sha256(db.read_bytes()).hexdigest() == fingerprint
    finally:
        service.close()


def test_import_preserves_frozen_rule_progress_and_file_references(legacy_db):
    db, task = legacy_db
    task_id = task["task_id"]
    source = {**task["source"], "file_id": "core-source"}
    plan = {"shop_name": "fixture-shop"}
    standard = {"sha256": digest(plan)}
    manifest = digest(["task:" + task_id, standard["sha256"]])
    result = {"fixture": True}
    receipt = {
        "task_id": task_id, "result_id": "result-1",
        "execution_id": "execution-1", "result_sha256": digest(result),
    }
    ledger_store = Store(db.parent)
    with closing(ledger_store.db) as connection, connection:
        frozen = {
            **task, "state": "COMPLETED", "source": source, "shop_id": plan["shop_name"],
            "input_manifest_ref": manifest, "standard": standard, "standard_sha256": standard["sha256"],
            "execution_id": "execution-1", "result_sha256": receipt["result_sha256"],
            "progress": {"oms": "COLLECTED"},
        }
        connection.execute("UPDATE tasks SET body=? WHERE id=?", (json.dumps(frozen), task_id))
        connection.execute(
            "INSERT INTO web_manifests VALUES (?,?,?,?,?)",
            (manifest, task["employee_id"], "task:" + task_id, json.dumps(standard), json.dumps(plan)),
        )
        connection.execute(
            "INSERT INTO web_results VALUES (?,?,?,?)",
            (task_id, "result-1", json.dumps(result), json.dumps(receipt)),
        )
        item = {
            "object_id": source["sha256"], "role": "frozen_plan_source", "name": source["name"],
            "size": source["size"], "sha256": source["sha256"], "operation_id": "original-1",
            "mime": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        }
        TaskFileArchive(ledger_store).record_core_file(connection, task_id, "inputs", task_id, item, source["file_id"])
    with open_workspace(db) as connection:
        [record] = records(connection)
    payload = record["payload"]
    assert payload["preview"]["plan"] == plan
    assert payload["task"]["progress"] == frozen["progress"]
    assert payload["result"]["receipt"] == receipt
    assert payload["archive"]["inputs"]["files"][0]["file_id"] == source["file_id"]
    assert record["summary"]["archive_state"] == "PARTIAL"

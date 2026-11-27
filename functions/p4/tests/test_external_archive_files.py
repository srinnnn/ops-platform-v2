import json
import os
from hashlib import sha256

import pytest

from p4.agent import Agent
from p4.core_files import CoreFiles, FileArchiveError
from p4.external_archive import BrowserFileArchive, COLUMBIA_NAMES, RAPIDO_NAMES, safe_read
from p4.file_archive import ArchiveFile, MAX_FILE_BYTES, TaskFileArchive
from p4.platform import Store


WORKFLOWS = [
    ("columbia", "direct", ("brand", "second", "platform", "master")),
    ("columbia", "legacy", ("brand", "platform")),
    ("columbia", "membership", ("brand", "platform", "master")),
    ("columbia", "web", ("brand",)),
    ("columbia", "coupon", ("brand",)),
    ("columbia", "fixed-price", ("brand", "platform")),
    ("rapido", "price", ("price", "backend", "original")),
    ("rapido", "post", ("price", "backend", "listing", "commission", "follow")),
]


def local_review(tmp_path, tool, workflow, roles):
    store = Store(tmp_path / "platform")
    root = tmp_path / "local"
    run_id = "2026-11-19_00-00-00_合成复核_01234567"
    folder = root / run_id
    folder.mkdir(parents=True)
    labels = COLUMBIA_NAMES if tool == "columbia" else RAPIDO_NAMES
    content = b"source-bytes"
    digest = sha256(content).hexdigest()
    files = []
    for role in roles:
        name = f"{labels[role]}_原始快照.xlsx"
        (folder / name).write_bytes(content)
        files.append({"role": role, "snapshot": name, "sha256": digest, "size": len(content),
                      "filename": "same-original-name.xlsx"})
    task = store.create("user", "one", {"tool": tool, "standard_sha256": digest})
    tid = task["task_id"]
    proof = {k: task[k] for k in ("task_id", "tool", "standard_sha256")}
    manifest = {"task_id": run_id, "p4_binding": proof, "browser_module": workflow, "inputs": files}
    (folder / "任务信息.json").write_text(json.dumps(manifest), encoding="utf-8")
    result = b'{"results":[{"status":"PASS"}]}'
    (folder / "完整结果.json").write_bytes(result)
    (folder / "复核日志.jsonl").write_bytes(b'{"event":"finished"}\n')
    task = store.update({**task, "state": "RUNNING"}, task["revision"])
    info = {**proof, "complete": True, "outcome": "PASS",
            "details": {"local_run_id": run_id, "archive_hashes": {
                name: sha256((folder / name).read_bytes()).hexdigest()
                for name in ("完整结果.json", "复核日志.jsonl")
            }}}
    return store, folder, task, info


@pytest.mark.parametrize(("tool", "workflow", "roles"), WORKFLOWS)
def test_subworkflow_uses_its_required_roles_and_keeps_distinct_same_content(tmp_path, tool, workflow, roles):
    store, folder, task, result = local_review(tmp_path, tool, workflow, roles)
    reader = BrowserFileArchive(store, folder.parent)
    reader.prepare(task, folder.name)
    prelaunch = reader.ledger.snapshot(task["task_id"])["inputs"]
    assert prelaunch["state"] == "NOT_STAGED"
    assert {item["role"] for item in prelaunch["files"]} == set(roles)
    assert len({item["operation_id"] for item in prelaunch["files"]}) == len(roles)
    if workflow in ("web", "coupon"):
        capture = b'{"collection_complete": true}'
        (folder / "网页原始记录.json").write_bytes(capture)
        result["details"]["archive_hashes"]["网页原始记录.json"] = sha256(capture).hexdigest()
    terminal = Agent(store).accept(task["task_id"], result)
    reader.finalize(terminal)
    snapshot = reader.ledger.snapshot(task["task_id"])
    assert snapshot["inputs"]["state"] == "PENDING"
    assert {f["role"] for f in snapshot["inputs"]["files"]} == set(roles) | (
        {"page_capture"} if workflow in ("web", "coupon") else set()
    )
    assert {f["role"] for f in snapshot["output"]["files"]} == {"review_result", "review_log"}
    assert {f["object_id"]: f["operation_id"] for f in snapshot["inputs"]["files"] if f["role"] in roles} == {
        f["object_id"]: f["operation_id"] for f in prelaunch["files"]
    }


@pytest.mark.parametrize(("fault", "error"), [
    ("cross_task", "ARCHIVE_RESULT_BINDING_MISMATCH"),
    ("changed", "ARCHIVE_SOURCE_CHANGED"),
    ("missing", "ARCHIVE_REQUIRED_FILES_MISSING"),
    ("pending_capture", "ARCHIVE_CAPTURE_INCOMPLETE"),
    ("changed_result", "ARCHIVE_RESULT_CHANGED"),
])
def test_scope_failure_leaves_an_explainable_pending_phase(tmp_path, fault, error):
    store, folder, task, result = local_review(tmp_path, "columbia", "web", ("brand",))
    reader = BrowserFileArchive(store, folder.parent)
    reader.ledger.begin(task["task_id"])
    reader.prepare(task, folder.name)
    source = folder / "原表_原始快照.xlsx"
    capture = folder / "网页原始记录.json"
    capture.write_text(json.dumps({"collection_complete": fault != "pending_capture"}), encoding="utf-8")
    result["details"]["archive_hashes"][capture.name] = sha256(capture.read_bytes()).hexdigest()
    if fault == "cross_task":
        result["details"]["local_run_id"] = "2026-11-19_00-00-01_其他复核_01234567"
    elif fault == "changed":
        source.write_bytes(b"modified")
    elif fault == "missing":
        source.unlink()
    elif fault == "changed_result":
        (folder / "完整结果.json").write_bytes(b"modified")
    terminal = Agent(store).accept(task["task_id"], result)
    reader.finalize(terminal)
    observed = reader.ledger.snapshot(task["task_id"])
    phase = "output" if fault == "changed_result" else "inputs"
    assert observed["state"] == "PENDING" and observed[phase]["error"] == error
    assert store.get(task["task_id"])["state"] == "COMPLETED"


def test_rejects_non_manifest_paths_and_over_limit_files(tmp_path):
    with pytest.raises(FileArchiveError, match="ARCHIVE_PATH_UNAPPROVED"):
        safe_read(tmp_path, "../unrelated.xlsx")
    ledger = TaskFileArchive(Store(tmp_path / "platform"))
    ledger.begin("task", "batch")
    data = b"z" * (MAX_FILE_BYTES + 1)
    with pytest.raises(FileArchiveError, match="FILE_SIZE_LIMIT"):
        ledger.stage("task", "inputs", "batch", [ArchiveFile("book", "book", "book.xlsx", "binary", data)])
    assert not ledger.snapshot("task")["inputs"]["files"]


@pytest.mark.skipif(os.name != "nt", reason="Windows extended path handling")
def test_rituals_native_can_write_and_read_evidence_beyond_max_path(tmp_path):
    from rituals_audit.p4_archive import write_bytes

    parts = ["record" + "s" * 27] * 7 + ["result.json"]
    artifact = tmp_path.joinpath(*parts)
    assert len(str(artifact)) > 260
    write_bytes(artifact, b"same bytes")
    write_bytes(artifact, b"same bytes")
    assert safe_read(tmp_path, *parts) == b"same bytes"
    with pytest.raises(ValueError, match="P4_ARCHIVE_CONTENT_CHANGED"):
        write_bytes(artifact, b"different bytes")


def test_core_file_scope_and_revocation_preserve_original_operation(core, tmp_path):
    import httpx

    from p4.core_files import CoreFiles
    from p4.platform import CoreClient

    core["control"]("receipts")
    store = Store(tmp_path / "platform")
    ledger = TaskFileArchive(store)
    tasks = [store.create("user", key, {"brand_id": core["brand"], "application_id": "p4-review"})
             for key in ("first", "second")]
    data = b"original bytes, same filename in two batches"
    client = CoreClient(core["url"], "user", mode="local_synthetic")
    try:
        archived = []
        for task in tasks:
            tid = task["task_id"]
            ledger.begin(tid, tid)
            ledger.stage(tid, "inputs", tid, [ArchiveFile("source", "source", "原表%2F.xlsx", "binary", data)])
            first = ledger.transfer(task, CoreFiles(client))
            assert ledger.transfer(task, CoreFiles(client)) == first
            archived.append(first["inputs"]["files"][0])
        assert archived[0]["file_id"] != archived[1]["file_id"]

        item = archived[0]
        expected = {"expected_size": item["size"], "expected_sha256": item["sha256"],
                    "expected_name": item["name"]}
        reader = CoreFiles(client)
        assert reader.authorized_download(tasks[0], item["file_id"], **expected) == data
        with pytest.raises(FileArchiveError, match="FILE_METADATA_MISMATCH"):
            reader.authorized_download(tasks[1], item["file_id"], **expected)
        with pytest.raises(httpx.HTTPStatusError) as cross_brand:
            reader.authorized_download({**tasks[0], "brand_id": "different-brand"}, item["file_id"], **expected)
        assert cross_brand.value.response.status_code == 404

        task = tasks[0]
        ledger.stage(task["task_id"], "output", "result", [ArchiveFile("result", "result", "result.json", "application/json", b"{}")])
        core["req"]("PUT", f"/employees/user/brands/{core['brand']}/modules/P4",
                    json={"active": False, "expected_revision": 1, "expected_brand_epoch": 1, "reason": "synthetic revoke"})
        denied = ledger.transfer(task, CoreFiles(client))
        assert denied["state"] == "PENDING" and denied["output"]["error"] == "FILE_HTTP_403"
        assert denied["output"]["files"][0]["file_id"] is None
        assert ledger.transfer(task, CoreFiles(client)) == denied
    finally:
        client.close()

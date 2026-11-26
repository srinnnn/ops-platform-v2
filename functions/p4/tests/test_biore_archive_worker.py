from hashlib import sha256
from secrets import token_urlsafe
from time import time

import httpx
import pytest

from p4.biore_archive_worker import BioreArchiveWorker, resume_paused_archive
from p4.core_files import FileArchiveError, ServiceFileReceipt
from p4.core_service_files import configured_service_transport
from p4.file_archive import ArchiveFile, TaskFileArchive
from p4.platform import Store


class FileService:
    def __init__(self, failure=None):
        self.failure = failure
        self.receipts = {}
        self.uploads = []

    def receipt(self, scope, operation_id):
        return self.receipts.get(operation_id)

    def upload(self, scope, operation_id, *, name, role, content, sha256):
        self.uploads.append(operation_id)
        if role == "result" and self.failure:
            if self.failure == "timeout":
                raise httpx.ReadTimeout("Synthetic interruption")
            request = httpx.Request("PUT", "https://core.example.test")
            httpx.Response(self.failure, request=request).raise_for_status()
        receipt = ServiceFileReceipt(operation_id, role + "-file", len(content), sha256, role, name)
        self.receipts[operation_id] = receipt
        return receipt


def stage_handoff(store):
    task = store.create("employee", "review", {"tool": "biore", "brand_id": "biore",
                                               "application_id": "p4-biore-review"})
    task = store.update({**task, "state": "COMPLETED", "local_result": "saved.json"}, task["revision"])
    original = ArchiveFile("sheet", "frozen_plan_source", "source.xlsx", "application/xlsx", b"raw")
    result = ArchiveFile("run", "audit_package", "result.zip", "application/zip", b"zip")
    ledger = TaskFileArchive(store)
    snapshot = ledger.stage_biore_handoff(task, "plan", "run", [original], result)
    assert ledger.stage_biore_handoff(task, "plan", "run", [original], result) == snapshot
    return task["task_id"], snapshot, original, result


def test_worker_recovers_persisted_partial_archive_after_restart(tmp_path):
    first = Store(tmp_path)
    service = FileService(failure="timeout")
    try:
        task_id, initial, _, _ = stage_handoff(first)
        worker = BioreArchiveWorker(first, service)
        assert worker.run_next(time())
        pending = worker.ledger.snapshot(task_id)
        assert pending["inputs"]["state"] == "VERIFIED"
        assert pending["output"]["error"] == "FILE_REQUEST_UNCONFIRMED"
        attempts, due = first.db.execute("SELECT attempts, next_attempt_at FROM biore_archive_jobs").fetchone()
        assert attempts == 1 and not worker.run_next(due - 0.1)
    finally:
        first.db.close()

    restarted = Store(tmp_path)
    try:
        service.failure = None
        worker = BioreArchiveWorker(restarted, service)
        assert worker.run_next(due)
        assert not worker.run_next(due + 600)
        complete = worker.ledger.snapshot(task_id)
        orig_op, out_op = (initial[phase]["files"][0]["operation_id"] for phase in ("inputs", "output"))
        assert service.uploads == [orig_op, out_op, out_op]
        assert complete["state"] == "VERIFIED" and complete["inputs"] == pending["inputs"]
        assert complete["output"]["files"][0]["sha256"] == sha256(b"zip").hexdigest()
    finally:
        restarted.db.close()


@pytest.mark.parametrize("status", [401, 403, 409, 413, 422])
def test_worker_pauses_non_retryable_errors_until_explicit_resume(tmp_path, status):
    store = Store(tmp_path)
    try:
        task_id, initial, original, result = stage_handoff(store)
        service = FileService(failure=status)
        worker = BioreArchiveWorker(store, service)
        now = time()
        assert worker.run_next(now)
        assert not worker.run_next(now + 600)
        assert worker.ledger.snapshot(task_id)["output"]["error"] == f"FILE_HTTP_{status}"
        current = store.get(task_id)
        worker.ledger.stage_biore_handoff(current, "plan", "run", [original], result)
        assert not worker.run_next(now + 600)
        assert resume_paused_archive(store, task_id)
        assert not resume_paused_archive(store, task_id)
        service.failure = None
        assert worker.run_next(now + 600)
        operation_id = initial["output"]["files"][0]["operation_id"]
        assert service.uploads[1:] == [operation_id, operation_id]
        assert worker.ledger.snapshot(task_id)["state"] == "VERIFIED"
    finally:
        store.db.close()


def test_replayed_handoff_enqueues_legacy_pending_task_with_original_ids(tmp_path):
    store = Store(tmp_path)
    try:
        task_id, initial, original, result = stage_handoff(store)
        with store.db:
            store.db.execute("DELETE FROM biore_archive_jobs WHERE task_id=?", (task_id,))
        worker = BioreArchiveWorker(store, FileService())
        assert not worker.run_next(time())
        recovered = worker.ledger.stage_biore_handoff(store.get(task_id), "plan", "run", [original], result)
        assert recovered == initial
        assert worker.run_next(time())
        assert worker.ledger.snapshot(task_id)["state"] == "VERIFIED"
    finally:
        store.db.close()


def test_configured_transport_reads_the_bare_b64url_secret_from_environment(monkeypatch):
    key = "OPS_BUSINESS_CORE_WORKLOAD_SECRET"
    monkeypatch.delenv(key, raising=False)
    assert configured_service_transport({}) is None
    config = {"mode": "local_synthetic", "biore_archive_core_origin": "http://127.0.0.1:8080"}
    with pytest.raises(FileArchiveError, match="CORE_WORKLOAD_SECRET_MISSING_OR_INVALID"):
        configured_service_transport(config)
    secret = token_urlsafe(32)
    monkeypatch.setenv(key, secret + "=")
    with pytest.raises(FileArchiveError, match="CORE_WORKLOAD_SECRET_MISSING_OR_INVALID"):
        configured_service_transport(config)
    monkeypatch.setenv(key, secret)
    transport = configured_service_transport(config)
    try:
        assert transport.workload_bearer() == secret
        assert transport.http.base_url == httpx.URL("http://127.0.0.1:8080/api/core/v1/")
    finally:
        transport.close()

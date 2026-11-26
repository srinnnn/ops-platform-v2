import io
import json
from contextlib import nullcontext
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from zipfile import ZipFile

import httpx
import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook

from p4.core_files import CoreFiles, FileArchiveError, ServiceFileArchive, ServiceFileReceipt, file_scope
from p4.platform import CoreClient, create_app
from p4.runtime import LocalRuntime


XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def body(response):
    response.raise_for_status()
    return response.json()


def import_workbook(client, name, target):
    book = Workbook()
    book.active.title = "Synthetic mechanism"
    book.active.append(["商品ID", "SKU", "活动价", "实际到手价"])
    book.active.append(["123456789001", "12345678900101", 100, target])
    buffer = io.BytesIO()
    book.save(buffer)
    content = buffer.getvalue()
    item = body(client.post("/api/v1/import", files={"file": (name, content, XLSX)}))
    return item["artifact_id"], content


def freeze(client, target):
    primary = import_workbook(client, "main.xlsx", target)
    extra = import_workbook(client, "extra.xlsx", 201)
    unrelated = import_workbook(client, "unrelated.xlsx", 19001)
    mapping = body(client.post("/api/v1/mappings", json={
        "artifact_id": primary[0], "sheet": "Synthetic mechanism", "start_row": 2, "end_row": 2,
        "columns": {"item_id": "A", "sku_id": "B", "activity_price": "C", "target_price": "D"},
        "absent_fields": ["official_discount", "item_discount", "coupon_discount", "gift"],
        "wizard_checked": True, "blank_discounts_zero": True, "blank_gifts_none": True,
        "calculation_confirmed": True, "confirmed": True,
    }))
    now = datetime.now(timezone.utc)
    plan = body(client.post("/api/v1/plans", json={
        "title": "SYNTHETIC P4 FILE ARCHIVE", "shop_name": "SYNTHETIC", "phase": "现货",
        "phase_start": (now - timedelta(hours=1)).isoformat(),
        "phase_end": (now + timedelta(hours=1)).isoformat(),
        "modules": ["calculation"], "buyer_scene": "SYNTHETIC", "confirmed": True,
        "artifact_ids": [primary[0], extra[0]], "mapping_id": mapping["id"], "entries": mapping["entries"],
    }))
    return plan["id"], dict([primary, extra]), unrelated[0]


class SyntheticFileService:
    """Test the workflow at the transport boundary while Core wire fields are pending."""

    def __init__(self, task, fault):
        self.scope = file_scope(task)
        self.fault = fault
        self.injected_failure = False
        self.uploads = []
        self.receipts = {}
        self.files = {}
        self.lost_readbacks = set()

    def receipt(self, scope, operation_id):
        assert scope == self.scope
        if operation_id in self.lost_readbacks:
            self.lost_readbacks.remove(operation_id)
            raise httpx.ReadTimeout("synthetic receipt query timeout")
        return self.receipts.get(operation_id)

    def upload(self, scope, operation_id, *, name, role, content, sha256):
        assert scope == self.scope
        assert operation_id not in self.receipts
        self.uploads.append(operation_id)
        fail_this_upload = (self.fault in ("service_lost_receipt", "service_uncommitted")
                            and role == "result" and not self.injected_failure)
        if fail_this_upload and self.fault == "service_uncommitted":
            self.injected_failure = True
            raise httpx.ConnectTimeout("synthetic interruption before commit")
        file_id = "service-" + operation_id
        receipt = ServiceFileReceipt(operation_id, file_id, len(content), sha256, role, name)
        self.receipts[operation_id] = receipt
        self.files[file_id] = (name, content)
        if fail_this_upload:
            self.injected_failure = True
            self.lost_readbacks.add(operation_id)
            raise httpx.ReadTimeout("synthetic interruption after commit")
        return receipt

    def download(self, reader, task, file_id, *, expected_sha256, expected_size, expected_name=None):
        reader.require_owner(task)
        if file_scope(task) != self.scope:
            raise FileArchiveError("FILE_METADATA_MISMATCH")
        name, content = self.files[file_id]
        if expected_name is not None:
            assert name == expected_name
        assert len(content) == expected_size and sha256(content).hexdigest() == expected_sha256
        return content


@pytest.mark.parametrize(("override", "expected_error"), [
    ({"operation_id": "different-operation"}, "FILE_RECEIPT_MISMATCH"),
    ({"sha256": "different-hash"}, "FILE_RECEIPT_MISMATCH"),
    ({"size": -1}, "FILE_RECEIPT_MISMATCH"),
    ({"file_id": "../another-file"}, "INVALID_CORE_FILE_ID"),
    ({}, "FILE_DOWNLOAD_INTEGRITY_MISMATCH"),
])
def test_service_archive_requires_matching_receipt_and_readback(override, expected_error):
    content = b"synthetic original"
    task = {"task_id": "task", "brand_id": "brand", "application_id": "app"}
    digest = sha256(content).hexdigest()
    item = {"operation_id": "operation", "role": "frozen_plan_source",
            "name": "source.txt", "size": len(content), "sha256": digest}

    class Service:
        def receipt(self, scope, operation_id):
            assert scope == file_scope(task) and operation_id == item["operation_id"]
            receipt = ServiceFileReceipt(operation_id, "file", len(content), digest, "original", item["name"])
            return replace(receipt, **override)

    class Reader:
        def require_owner(self, current):
            assert current == task

        def authorized_download(self, *args, **kwargs):
            assert override == {}, "Invalid receipt must be rejected before download"
            raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")

    with pytest.raises(FileArchiveError, match=expected_error):
        ServiceFileArchive(Service(), Reader()).archive(task, item, content)


@pytest.mark.parametrize(("target", "outcome", "fault"), [
    (100, "PASS", None),
    (99, "FAIL", "lost_receipt"),
    (100, "PASS", "wrong_actor"),
    (100, "PASS", "disabled"),
    (100, "PASS", "service_lost_receipt"),
    (99, "FAIL", "service_uncommitted"),
    (100, "PASS", "employee_handoff"),
])
def test_biore_runtime_archives_only_bound_files(core, tmp_path, monkeypatch, target, outcome, fault):
    from biore_review.api import create_app as create_biore

    core["control"]("receipts")
    root = tmp_path / "p4"
    headers = {"Authorization": "Bearer synthetic-ui"}
    biore = create_biore(tmp_path / "biore", "synthetic-ui", background=False, minimum_free=0)
    p4 = create_app(core["url"], root, {"operator": "user", "other": "admin"},
                    enable_biore_handoff=fault == "employee_handoff")
    with TestClient(biore, headers=headers) as local, TestClient(p4) as api:
        plan, inputs, unrelated_id = freeze(local, target)
        path = f"/api/v1/p4-standards/{plan}"
        standard = body(local.get(path))["standard_sha256"]
        assert local.get(f"{path}/source-files/{unrelated_id}").status_code == 404
        assert local.get(path + "/source-files", headers={"Authorization": ""}).status_code == 401

        owner = {"X-P4-Identity": "operator", "Idempotency-Key": "archive-task"}
        task = body(api.post("/api/p4/v1/tasks", headers=owner, json={
            "tool": "biore", "brand_id": core["brand"], "shop_id": "synthetic", "application_id": "p4-review",
            "operation": "review", "standard_sha256": standard,
        }))
        task_path = f"/api/p4/v1/tasks/{task['task_id']}"
        task = body(api.post(task_path + "/dispatch", headers=owner))
        resource = core["req"]("POST", "/automation/resources", actor="service", expect=201, json={
            "enrollment_approval_ref": "p4-approval", "resource_kind": "EMPLOYEE_AGENT", "runtime_version": "1.0.0",
            "capabilities": ["review"], "idempotency_key": "archive-resource",
        })["resource_id"]
        core["control"]("resource", ID=resource)

        class LocalTool:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                pass

            get = local.get
            stream = local.stream

            def post(self, route, **kwargs):
                response = local.post(route, **kwargs)
                if route == "/api/v1/runs":
                    run_id = body(response)["id"]
                    assert local.get(f"{path}/runs/{run_id}/evidence-package").status_code == 400
                    body(local.post(f"/api/v1/runs/{run_id}/finish"))
                return response

        monkeypatch.setattr(LocalRuntime, "local_tool", lambda self, settings: LocalTool())
        original = CoreClient.request
        uploads = []
        lost = set()
        committed = {}

        def transport(client, method, route, **kwargs):
            if method == "GET" and route in lost:
                lost.remove(route)
                raise httpx.ReadTimeout("synthetic receipt read failure")
            result = original(client, method, route, **kwargs)
            if method == "POST" and route == "/files":
                operation = kwargs["headers"]["Operation-Id"]
                uploads.append(operation)
                if fault == "lost_receipt" and kwargs["files"]["file"][2] == "application/zip":
                    committed.update(operation_id=operation, file_id=result["file_id"])
                    lost.add(f"/operations/{operation}")
                    raise httpx.ReadTimeout("synthetic upload response loss after Core commit")
            return result

        monkeypatch.setattr(CoreClient, "request", transport)
        settings = {"local_standard_id": plan, "request": {"plan_id": plan, "auto_collect": False}}
        if fault != "disabled":
            settings["file_archive_identity"] = "admin" if fault == "wrong_actor" else "user"
        config = {
            "mode": "local_synthetic", "core_url": core["url"], "root": str(root),
            "resource_id": resource, "resource_identity": resource, "tools": {"biore": settings},
        }
        handoffs = []

        class HandoffClient:
            def put(self, route, *, content, headers):
                assert route == task_path + "/biore-archive-handoff"
                headers = {**headers, **owner}
                if not handoffs:
                    assert "file_archive" not in body(api.get(task_path, headers=owner))
                    denied = api.put(route, content=content, headers={**headers, "X-P4-Identity": "other"})
                    assert denied.status_code == 403
                    wrong_execution = api.put(route, content=content,
                                              headers={**headers, "X-P4-Execution-Id": "different"})
                    assert wrong_execution.status_code == 409
                    damaged = api.put(route, content=content + b"changed", headers=headers)
                    assert damaged.status_code == 422
                    unrelated = b"not the task package"
                    invalid = api.put(route, content=unrelated, headers={
                        **headers, "X-P4-Archive-Sha256": sha256(unrelated).hexdigest(),
                    })
                    assert invalid.status_code == 422 and invalid.json()["detail"] == "ARCHIVE_PACKAGE_INVALID"
                    assert "file_archive" not in body(api.get(task_path, headers=owner))
                reply = api.put(route, content=content, headers=headers)
                archive = body(reply)
                handoffs.append((content, archive))
                if len(handoffs) == 1:
                    raise httpx.ReadTimeout("synthetic P4 handoff response loss")
                return reply

            def get(self, route):
                return api.get(route, headers=owner)

        if fault == "employee_handoff":
            settings["archive_handoff"] = {"url": "http://127.0.0.1:19140", "identity": "operator"}
            monkeypatch.setattr(LocalRuntime, "biore_handoff_client", lambda *_: nullcontext(HandoffClient()))
        service = None
        if fault in ("service_lost_receipt", "service_uncommitted", "employee_handoff"):
            service = SyntheticFileService(task, fault)
            monkeypatch.setattr(CoreFiles, "authorized_download",
                                lambda reader, *args, **kwargs: service.download(reader, *args, **kwargs))
        runtime = LocalRuntime(config, biore_file_service=service)
        try:
            final = runtime.run_once()
            assert final["state"] == "COMPLETED" and final["review_outcome"] == outcome
            assert final.get("audit_receipt")
        finally:
            runtime.close()

        fetched = body(api.get(task_path, headers=owner))
        assert api.get(task_path, headers={"X-P4-Identity": "other"}).status_code == 403
        if fault == "disabled":
            assert "file_archive" not in fetched and not uploads
            return
        archive = fetched["file_archive"]
        if fault == "employee_handoff":
            assert final["file_archive"] == {"state": "PENDING", "error": "FILE_REQUEST_UNCONFIRMED"}
            assert archive == handoffs[0][1] and archive["state"] == "PENDING"
            assert {f["object_id"] for f in archive["inputs"]["files"]} == set(inputs)
            assert len(archive["output"]["files"]) == 1 and not service.uploads
            monkeypatch.setattr(LocalRuntime, "local_tool", lambda *_: pytest.fail("Retry must reuse saved bytes"))
            retry = LocalRuntime(config, biore_file_service=service)
            try:
                assert retry.retry_file_archive(task["task_id"]) == archive
                assert retry.retry_file_archive(task["task_id"]) == archive
            finally:
                retry.close()
            assert handoffs[1] == handoffs[0]
            changed = io.BytesIO(handoffs[0][0])
            with ZipFile(changed, "a") as package:
                package.writestr("extra.txt", "changed after acceptance")
            reply = api.put(task_path + "/biore-archive-handoff", content=changed.getvalue(), headers={
                **owner, "Content-Type": "application/zip", "X-P4-Execution-Id": task["execution_id"],
                "X-P4-Archive-Sha256": sha256(changed.getvalue()).hexdigest(),
            })
            assert reply.status_code == 409 and reply.json()["detail"] == "STAGED_FILE_CHANGED"
            assert body(api.get(task_path, headers=owner))["file_archive"] == archive
            service_settings = {k: v for k, v in settings.items() if k != "archive_handoff"}
            service_runtime = LocalRuntime({**config, "tools": {"biore": service_settings}}, biore_file_service=service)
            try:
                archive = service_runtime.retry_file_archive(task["task_id"])
                assert service_runtime.retry_file_archive(task["task_id"]) == archive
            finally:
                service_runtime.close()
            assert len(body(local.get("/api/v1/workspace"))["runs"]) == 1
        else:
            assert archive == final["file_archive"]
        if fault == "wrong_actor":
            assert archive["state"] == "PENDING" and not uploads
            assert archive["inputs"]["error"] == archive["output"]["error"] == "FILE_ACTOR_MISMATCH"
            return
        if fault in ("lost_receipt", "service_lost_receipt", "service_uncommitted"):
            assert archive["inputs"]["state"] == "VERIFIED"
            assert archive["output"]["state"] == "PENDING"
            assert archive["output"]["error"] == "FILE_REQUEST_UNCONFIRMED"
            pending = archive["output"]["files"][0]
            assert pending["file_id"] is None
            if service is not None:
                assert pending["operation_id"] == service.uploads[-1]
            else:
                assert pending["operation_id"] == committed["operation_id"]
            retry = LocalRuntime(config, biore_file_service=service)
            try:
                archive = retry.retry_file_archive(task["task_id"])
                assert retry.retry_file_archive(task["task_id"]) == archive
            finally:
                retry.close()
            expected_id = (service.receipts[pending["operation_id"]].file_id if service is not None
                           else committed["file_id"])
            assert archive["output"]["files"][0]["file_id"] == expected_id
            assert len(body(local.get("/api/v1/workspace"))["runs"]) == 1
        assert archive["state"] == "VERIFIED"
        if service is not None:
            assert not uploads
            assert len(service.receipts) == 3
            assert len({receipt.file_id for receipt in service.receipts.values()}) == 3
            assert len(service.uploads) == (4 if fault == "service_uncommitted" else 3)
            if fault == "service_uncommitted":
                assert service.uploads[-1] == service.uploads[-2]
        else:
            assert len(uploads) == 3
        assert body(api.get(task_path, headers=owner))["file_archive"] == archive
        assert local.get(f"/api/v1/p4-standards/wrong/runs/{archive['output']['local_ref']}/evidence-package").status_code == 404

        client = CoreClient(core["url"], "user", mode="local_synthetic")
        try:
            files = CoreFiles(client)
            for item in archive["inputs"]["files"]:
                content = files.authorized_download(task, item["file_id"], expected_sha256=item["sha256"], expected_size=item["size"])
                assert content == inputs[item["object_id"]]
            item = archive["output"]["files"][0]
            package = files.authorized_download(task, item["file_id"], expected_sha256=item["sha256"], expected_size=item["size"])
            assert sha256(package).hexdigest() == item["sha256"]
            with pytest.raises(FileArchiveError, match="FILE_METADATA_MISMATCH"):
                files.authorized_download({**task, "task_id": "wrong-task"}, item["file_id"],
                                          expected_sha256=item["sha256"], expected_size=item["size"])
            with ZipFile(io.BytesIO(package)) as zip_file:
                assert zip_file.testzip() is None
                assert "journal.json" not in zip_file.namelist()
                assert f"objects/{unrelated_id}" not in zip_file.namelist()
                assert unrelated_id.encode() not in zip_file.read("audit-context.json")
                assert json.loads(zip_file.read("run.json"))["report"]["conclusion"] == outcome
                assert all(zip_file.read("objects/" + oid) == content for oid, content in inputs.items())
            original_zip = local.get(f"/api/v1/runs/{archive['output']['local_ref']}/evidence-package")
            with ZipFile(io.BytesIO(original_zip.content)) as zip_file:
                assert "journal.json" in zip_file.namelist()
            (tmp_path / "archive-results.json").write_text(
                json.dumps({"tool": "biore", "review_outcome": outcome,
                            "task_id": task["task_id"], "archive": archive}, ensure_ascii=True, indent=2),
                encoding="utf-8",
            )
        finally:
            client.close()


@pytest.mark.parametrize("state", ["PENDING", "UNKNOWN", "COMMITTED", "NOT_APPLIED", "ROUTE_DISABLED"])
def test_archive_never_acknowledges_without_verified_bytes(state):
    task = {"task_id": "task", "brand_id": "brand", "application_id": "biore", "employee_id": "user"}
    item = {"operation_id": "synthetic-operation", "size": 3, "sha256": sha256(b"abc").hexdigest()}
    requested = []

    def request(reply):
        requested.append((reply.method, reply.url.path))
        if state == "ROUTE_DISABLED" and reply.url.path.endswith("/synthetic-operation"):
            return httpx.Response(404, text="404 page not found")
        responses = {
            "/api/core/v1/me": {"employee_id": "user"},
            "/api/core/v1/operations/synthetic-operation": {
                "operation_id": item["operation_id"], "operation_type": "file.upload",
                "state": state, "result_ref": {"type": "file", "id": "synthetic-file"},
            },
            "/api/core/v1/files/synthetic-file/metadata": {
                "file_id": "synthetic-file", "module_id": "P4", "brand_id": "brand",
                "task_id": "task", "application_id": "biore", "size": 3, "sha256": item["sha256"],
            },
            "/api/core/v1/files/synthetic-file/access-authorizations": {"authorization_id": "download"},
        }
        if reply.url.path.endswith("/content"):
            return httpx.Response(200, content=b"abd")
        return httpx.Response(200, json=responses[reply.url.path])

    client = CoreClient("http://127.0.0.1", "user", mode="local_synthetic")
    client.close()
    client.http = httpx.Client(base_url="http://127.0.0.1/api/core/v1", transport=httpx.MockTransport(request))
    try:
        expected = {
            "COMMITTED": "FILE_DOWNLOAD_INTEGRITY_MISMATCH",
            "NOT_APPLIED": "FILE_OPERATION_NOT_APPLIED",
            "ROUTE_DISABLED": "CORE_RECEIPT_ENDPOINT_UNAVAILABLE",
        }.get(state, "FILE_RECEIPT_UNCOMMITTED")
        with pytest.raises(FileArchiveError, match=expected):
            CoreFiles(client).archive(task, item, b"abc")
        assert ("POST", "/api/core/v1/files") not in requested
        assert all(method != "PUT" for method, _ in requested)
    finally:
        client.close()

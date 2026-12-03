"""Web upload -> separate employee engine -> P4 report/ZIP, with isolated identities."""
from base64 import urlsafe_b64encode
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from io import BytesIO
import json

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from openpyxl import Workbook

from biore_review.api import create_app
from p4.core_files import FileArchiveError, ServiceFileReceipt
from p4.core_service_files import CoreServiceFileTransport
from p4.platform import digest
from p4.web_authority import APP, BRAND
from p4.web_employee import run_web_assignment
from p4.web_review import create_web_app
from p4.web_workspace import BASE, CoreWorkspace, configured_workspace
from p4.tests.test_web_review import Authority


class CoreArchive:
    def __init__(self):
        self.files = {}
        self.receipts = {}
        self.uploads = []
        self.reads = []
        self.result_attempts = []

    def receipt(self, scope, operation_id):
        return self.receipts.get((scope["task_id"], operation_id))

    def upload(self, scope, operation_id, *, name, role, content, sha256):
        assert role in {"original", "result"}
        assert not self.receipt(scope, operation_id)
        assert len(content) > 0 and sha256
        key = scope["task_id"], operation_id
        if role == "result":
            self.result_attempts.append(key)
            if len(self.result_attempts) == 1:
                raise httpx.ReadTimeout("Core has not committed this attempt")
        self.files[key] = content
        self.receipts[key] = ServiceFileReceipt(
            operation_id, f"{role}-file", len(content), sha256, role, name,
        )
        self.uploads.append((scope["task_id"], role))
        raise httpx.ReadTimeout("Core committed but its reply was lost")

    def read_original(self, scope, operation_id, *, expected_size, expected_sha256):
        key = scope["task_id"], operation_id
        assert self.receipts[key].file_role == "original"
        content = self.files[key]
        assert len(content) == expected_size and sha256(content).hexdigest() == expected_sha256
        self.reads.append(scope["task_id"])
        return content


class CoreWorkspaceFixture:
    def __init__(self):
        self.documents = {}
        self.conflicts = 0
        self.lost_original_ack = False

    def handle(self, request):
        assert request.headers["Authorization"] == "Bearer isolated-workload"
        base = "/api/core/v1/" + BASE
        assert request.url.path.startswith(base)
        if request.url.path == base:
            if request.method == "POST":
                new = json.loads(request.content)
                existing = next((
                    doc for doc in self.documents.values()
                    if (doc["employee_id"], doc["idempotency_key"]) == (new["employee_id"], new["idempotency_key"])
                ), None)
                if existing:
                    if existing["request_sha256"] != new["request_sha256"]:
                        return httpx.Response(409, json={"error": {"code": "IDEMPOTENCY_CONFLICT"}})
                    return httpx.Response(200, json=existing)
                self.documents[new["task_id"]] = document = {**new, "revision": 1}
                return httpx.Response(201, json=document)
            assert request.method == "GET"
            owner, key = request.url.params["employee_id"], request.url.params.get("idempotency_key")
            items = [
                {k: v for k, v in doc.items() if k != "payload"}
                for doc in self.documents.values()
                if doc["employee_id"] == owner and (key is None or doc["idempotency_key"] == key)
            ]
            return httpx.Response(200, json={"items": items, "next_cursor": None})
        document = self.documents[request.url.path.removeprefix(base + "/")]
        if request.method == "GET":
            return httpx.Response(200, json=document)
        assert request.method == "PUT"
        update = json.loads(request.content)
        if self.conflicts == 0:
            document["revision"] += 1  # a concurrent writer won before this PUT
        if update["expected_revision"] != document["revision"]:
            self.conflicts += 1
            return httpx.Response(409, json={"error": {"code": "TASK_WORKSPACE_REVISION_CONFLICT"}})
        document.update(payload=update["payload"], summary=update["summary"], revision=document["revision"] + 1)
        if not self.lost_original_ack and document["summary"]["state"] == "AWAITING_CONFIRMATION":
            self.lost_original_ack = True
            raise httpx.ReadTimeout("The workspace committed but its acknowledgement was lost")
        return httpx.Response(200, json=document)


def synthetic_workbook():
    book = Workbook()
    sheet = book.active
    sheet.title = "活动"
    sheet.append(["商品ID", "SKU", "活动价", "实际到手价"])
    sheet.append(["900001", "990001", 100, 100])
    sheet.append(["900002", "990002", 100, 90])
    sheet.append(["900003", "990003", 100, 100])
    data = BytesIO()
    try:
        book.save(data)
        return data.getvalue()
    finally:
        book.close()


@pytest.mark.parametrize("storage", ["legacy", "core-file-only", "core-workspace"])
def test_web_upload_drives_the_separate_employee_engine(tmp_path, storage):
    in_core = storage != "legacy"
    remote_state = storage == "core-workspace"
    core = CoreArchive() if in_core else None
    provider = CoreWorkspaceFixture() if remote_state else None
    authority = Authority()
    desktop = create_app(tmp_path / "employee", ui_token="test-ui", minimum_free=0, background=False)
    auth = {"Authorization": "Bearer isolated-device"}
    with ExitStack() as stack:
        def new_web_runtime():
            workspace = None
            if remote_state:
                transport = CoreServiceFileTransport(
                    "https://isolated.invalid", lambda: "isolated-archive",
                    http_transport=httpx.MockTransport(provider.handle),
                )
                stack.callback(transport.close)
                workspace = CoreWorkspace(transport, workload_bearer=lambda: "isolated-workload")
            app = create_web_app(tmp_path / "server", authority, core, workspace=workspace)
            if not remote_state:
                stack.callback(app.state.store.db.close)
            return app, stack.enter_context(TestClient(app, headers=auth))

        web_app, remote = new_web_runtime()
        local = stack.enter_context(TestClient(desktop, headers={"Authorization": "Bearer test-ui"}))
        workbook = synthetic_workbook()
        base = "/api/p4/v2"
        hdr = {"Idempotency-Key":"synthetic-web-flow"}
        if in_core:
            draft_path = base+"/tasks/drafts"
            form = {"filename":"试点.xlsx","size":len(workbook),"sha256":sha256(workbook).hexdigest()}
            draft = remote.post(draft_path,json=form,headers=hdr)
            draft.raise_for_status()
            task = draft.json()
            tid = task["task_id"]
            path = base+"/tasks/"+tid
            assert task["state"] == "AWAITING_UPLOAD" and task["execution_id"] is None
            created = task["created_at"]
            assert datetime.fromisoformat(created).utcoffset() == timedelta(0)
            listed = remote.get(base+"/tasks", params={"idempotency_key":hdr["Idempotency-Key"]}).json()["items"][0]
            replay = remote.post(draft_path,json=form,headers=hdr).json()
            for item in (listed, replay):
                assert (item["task_id"], item["created_at"]) == (tid, created)
            assert remote.post(draft_path,json={**form,"filename":"other.xlsx"},headers=hdr).status_code == 409
            assert remote.post(path+"/dispatch").status_code == 409
            authority.owner = "another-employee"
            assert remote.get(path).status_code == 404
            assert remote.put(path+"/original",content=workbook,headers={
                "Content-Type":"application/octet-stream"}).status_code == 404
            authority.owner = "employee-1"
            assert remote.put(path+"/original",content=workbook[:-1],headers={
                "Content-Type":"application/octet-stream"}).status_code == 409
            assert not core.uploads
            if remote_state:
                assert remote.put(path+"/original",content=workbook,headers={
                    "Content-Type":"application/octet-stream"}).status_code == 503
                assert core.uploads == [(tid, "original")]
            assert remote.put(path+"/original",content=workbook,headers={
                "Content-Type":"application/octet-stream"}).json()["state"] == "AWAITING_CONFIRMATION"
            assert remote.post(path+"/dispatch").status_code == 409
            task = remote.get(path).json()
            uploaded = task["source"]
            assert uploaded["file_id"] == "original-file" and uploaded["sheets"] == ["活动"]
            assert remote.put(path+"/original",content=workbook,headers={
                "Content-Type":"application/octet-stream"}).json()["source"] == uploaded
            assert core.uploads == [(tid, "original")]
            preview_path = path+"/preview"
        else:
            uploaded = remote.post(base+"/inputs",params={"filename":"试点.xlsx"},content=workbook).json()
            preview_path = base+"/inputs/"+uploaded["upload_id"]+"/preview"
        now = datetime.now(timezone.utc)
        preview = remote.post(preview_path,json={
            "sheet":"活动","start_row":2,"end_row":4,"columns":{"item_id":"A","sku_id":"B","activity_price":"C","target_price":"D"},
            "absent_fields":["official_discount","coupon_discount","item_discount","gift"],
            "phase_start":(now-timedelta(hours=1)).isoformat(), "phase_end":(now+timedelta(hours=1)).isoformat(),"shop_id":"测试店"})
        preview.raise_for_status()
        frozen = preview.json()
        if remote_state:
            remote.close()
            web_app, remote = new_web_runtime()
            assert remote.get(path).json()["source"] == uploaded
            assert remote.get(base+"/toolkits", params={"brand_id": BRAND}).status_code == 404
        if in_core:
            assert core.reads == [tid]
            confirmation = {"input_manifest_ref":frozen["input_manifest_ref"]}
            first = remote.put(path+"/confirmation",json=confirmation).json()
            assert first["task_id"] == tid and first["state"] == "PREPARED" and first["execution_id"] is None
            assert remote.put(path+"/confirmation",json=confirmation).json() == first
        else:
            task = remote.post(base+"/tasks",headers=hdr,json={
                "application_id":APP,"brand_id":BRAND,"tool":"biore","operation":"review","shop_id":"测试店",
                "input_manifest_ref":frozen["input_manifest_ref"],"standard":frozen["standard"]}).json()
            tid = task["task_id"]
            path = base+"/tasks/"+tid
        if remote_state:
            original_dispatch = authority.dispatch
            def lose_reply(request, task):
                original_dispatch(request, task)
                raise HTTPException(503, "DISPATCH_UNCONFIRMED")
            authority.dispatch = lose_reply
            assert remote.post(path+"/dispatch").status_code == 503
            authority.dispatch = original_dispatch
            remote.get(path+"/input", headers={"X-P4-Execution-Id":"execution-1"}).raise_for_status()
            doc = provider.documents[tid]["payload"]["task"]
            assert doc["execution_id"] == "execution-1" and doc["delivery_origin_at"] == doc["confirmed_at"]
        remote.post(path+"/dispatch").raise_for_status()
        a = {"task_id":tid,"payload_ref":tid,"execution_id":"execution-1","lease_id":"lease-1",
             "fencing_token":1,"execution_target":"EMPLOYEE_AGENT"}

        def finish_without_browser(_):
            runs = desktop.state.store.list("run")
            assert len(runs) == 1 and runs[0]["auto_collection"] == "QUEUED"
            local.post("/api/v1/runs/"+runs[0]["id"]+"/finish").raise_for_status()

        if in_core:
            with pytest.raises(httpx.HTTPStatusError) as failed:
                run_web_assignment(remote,local,a,verify_lease=lambda: None,wait=finish_without_browser)
            assert failed.value.response.status_code == 503
            pending = remote.get(path).json()
            assert pending["archive_state"] == "PARTIAL" and pending["result_file_id"] is None
        if remote_state:
            remote.close()
            web_app, remote = new_web_runtime()
            assert remote.get(path).json()["archive_state"] == "PARTIAL"
        submitted = run_web_assignment(remote,local,a,verify_lease=lambda: None,wait=finish_without_browser)
        repeated = run_web_assignment(remote,local,a,verify_lease=lambda: None,wait=finish_without_browser)
        assert repeated == submitted
        detail = remote.get(path).json()
        assert detail["review_outcome"] == "UNKNOWN"
        assert [x["status"] for x in detail["findings"] if x["module"] == "calculation"] == ["PASS","FAIL","PASS"]
        assert any(x["module"] == "gift" and x["status"] == "UNKNOWN" for x in detail["findings"])
        run = desktop.state.store.list("run")[0]
        plan = desktop.state.store.get("plan",run["plan_id"])
        assert len(plan["entries"]) == 3 and plan["artifact_ids"] == [uploaded["sha256"]]
        assert run["plan_sha256"] == frozen["standard"]["sha256"]
        assert desktop.state.store.read_object(uploaded["sha256"]) == workbook
        assert detail["file_archive"]["inputs"]["files"][0]["sha256"] == uploaded["sha256"]
        assert detail["file_archive"]["output"]["files"][0]["sha256"]
        if in_core:
            assert detail["archive_state"] == "ARCHIVED"
            assert core.uploads == [(tid, "original"), (tid, "result")]
            assert len(core.result_attempts) == 2 and core.result_attempts[0] == core.result_attempts[1]
            assert (detail["original_file_id"],detail["result_file_id"]) == ("original-file","result-file")
            if remote_state:
                assert provider.conflicts == 1 and provider.lost_original_ack
                assert list(provider.documents) == [tid]
                saved = provider.documents[tid]
                assert saved["summary"]["archive_state"] == "ARCHIVED"
                assert saved["payload"]["preview"]["input_manifest_ref"] == detail["input_manifest_ref"]
                assert not hasattr(web_app.state, "store")
                assert not (tmp_path / "server").exists()
            else:
                db = web_app.state.store.db
                assert db.execute("SELECT count(*) FROM web_uploads").fetchone()[0] == 0
                assert db.execute("SELECT count(*) FROM task_archive_files WHERE content IS NOT NULL").fetchone()[0] == 0
                assert db.execute("SELECT count(*) FROM biore_archive_jobs").fetchone()[0] == 0
        assert digest(local.get(f"/api/v1/p4-web-tasks/{tid}/result").json()) == digest(
            desktop.state.store.get("web_result",tid))


def test_workspace_requires_a_dedicated_bearer_in_web_mode(monkeypatch):
    archive_bearer = urlsafe_b64encode(bytes(32)).decode().rstrip("=")
    workspace_bearer = urlsafe_b64encode(bytes([1]) * 32).decode().rstrip("=")
    name = "OPS_P4_BIORE_WORKSPACE_SECRET"
    transport = CoreServiceFileTransport(
        "https://isolated.invalid", lambda: archive_bearer,
        http_transport=httpx.MockTransport(lambda _: httpx.Response(401)),
    )
    try:
        with pytest.raises(ValueError, match="CORE_WORKSPACE_CREDENTIAL_REQUIRED"):
            CoreWorkspace(transport)
        monkeypatch.delenv(name, raising=False)
        with pytest.raises(FileArchiveError, match="CORE_WORKSPACE_SECRET_MISSING_OR_INVALID"):
            configured_workspace(transport)
        monkeypatch.setenv(name, workspace_bearer[:-1] + "B")  # noncanonical trailing bits
        with pytest.raises(FileArchiveError, match="CORE_WORKSPACE_SECRET_MISSING_OR_INVALID"):
            configured_workspace(transport)
        monkeypatch.setenv(name, archive_bearer)
        with pytest.raises(FileArchiveError, match="CORE_WORKSPACE_SECRET_REUSE"):
            configured_workspace(transport)
        monkeypatch.setenv(name, workspace_bearer)
        workspace = configured_workspace(transport)
        assert workspace.workload_bearer() == workspace_bearer
        with pytest.raises(HTTPException) as error:
            workspace.get("fixture-task")
        assert error.value.status_code == 503 and error.value.detail == "TASK_WORKSPACE_UNAVAILABLE"
    finally:
        transport.close()

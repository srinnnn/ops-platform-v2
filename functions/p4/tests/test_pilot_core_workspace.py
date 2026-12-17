"""Exercise the ordinary pilot routes with only the Core service kept alive."""

from copy import deepcopy
from hashlib import file_digest, sha256
from io import BytesIO
import json

import httpx
from fastapi import HTTPException
from fastapi.testclient import TestClient
from openpyxl import Workbook
import pytest

from platform_task_workspace import TaskWorkspaceClient
from p4.core_files import ServiceFileArchive, ServiceFileReceipt
from p4.file_archive import ArchiveFile
from p4.pilot import APPS, PREFIX, create_pilot_app
from p4.pilot_legacy import read_snapshot, restore_task
from p4.pilot_state import CorePilotState, LocalPilotState


PILOTS = [
    {
        "tool": tool, "brand": brand, "brand_id": brand.lower(),
        "shop_id": f"{brand.lower()}-fixture", "application_id": APPS[tool],
    }
    for tool, brand in (("anf", "ANF"), ("anf", "HCO"), ("bape", "BAPE"))
]


def test_core_listing_continues_past_multiple_filtered_pages():
    calls = []
    class Client:
        def list(self, owner, cursor):
            calls.append(cursor)
            shop, state, following = {
                "0": ("another", "FROZEN", "105"),
                "105": ("visible", "DRAFT", "55"),
                "55": ("visible", "FROZEN", "5"),
                "5": ("another", "FROZEN", None),
            }[cursor]
            summary = dict(employee_id=owner, task_id=cursor, brand_id="brand", application_id="app",
                           shop_id=shop, preparation_state=state, pilot=1)
            return {"items": [dict(employee_id=owner, task_id=cursor, revision=2, summary=summary)],
                    "next_cursor": following}
    state = CorePilotState({("brand","app"): Client()})
    page = state.listing("employee", "brand", "app", {"visible"}, 0)
    assert [row["task_id"] for row in page["items"]] == ["55"] and page["next_cursor"] == 5
    assert state.listing("employee", "brand", "app", {"visible"}, 5) == {"items": [], "next_cursor": None}
    assert calls == ["0", "105", "55", "5"]


@pytest.mark.parametrize("following", ["0", "05", "55", "56", "-1", "9223372036854775808", 12, ""])
def test_core_listing_rejects_invalid_or_repeated_cursor(following):
    class Client:
        def list(self, owner, cursor):
            assert cursor == "55"
            return {"items": [], "next_cursor": following}
    state = CorePilotState({("brand","app"): Client()})
    with pytest.raises(HTTPException) as error:
        state.listing("employee", "brand", "app", {"visible"}, 55)
    assert error.value.status_code == 503


class Core:
    def __init__(self, *, commit_before_failure):
        self.commit_before_failure = commit_before_failure
        self.rows = {}
        self.file_receipts = {}
        self.pending_operation = False
        self.uploads = []
        self.fail_upload = 1
        self.conflict = False
        self.http = httpx.Client(base_url="https://core.example.invalid/api/core/v1/",
                                 transport=httpx.MockTransport(self.workspace))

    def clients(self):
        result = {}
        for row in PILOTS:
            brand, app = row["brand_id"], row["application_id"]
            result[(brand, app)] = TaskWorkspaceClient(self.http, "P4", app, brand, lambda b=brand: b)
        return result

    @staticmethod
    def error(status, code):
        return httpx.Response(status, json={"error": {"code": code}})

    def workspace(self, req):
        _, _, _, _, module, app, brand, tasks, *task_id = req.url.path.strip("/").split("/")
        assert module == "P4" and tasks == "tasks"
        if req.headers.get("authorization") != f"Bearer {brand}":
            return self.error(403, "PERMISSION_DENIED")
        scope = brand, app
        rows = self.rows.setdefault(scope, {})
        if req.method == "POST":
            form = json.loads(req.content)
            for row in rows.values():
                if (form["employee_id"], form["idempotency_key"]) == (row["employee_id"], row["idempotency_key"]):
                    if form["request_sha256"] != row["request_sha256"]:
                        return self.error(409, "TASK_WORKSPACE_IDEMPOTENCY_CONFLICT")
                    return httpx.Response(200, json=row)
            rows[form["task_id"]] = {**form, "revision": 1}
            return httpx.Response(201, json=rows[form["task_id"]])
        if not task_id:
            items = [{k: v for k, v in row.items() if k != "payload"} for row in rows.values()
                     if row["employee_id"] == req.url.params["employee_id"]]
            return httpx.Response(200, json={"items": items, "next_cursor": None})
        row = rows.get(task_id[0])
        if row is None:
            return self.error(404, "TASK_WORKSPACE_NOT_FOUND")
        if req.method == "PUT":
            form = json.loads(req.content)
            if self.conflict:
                self.conflict = False
                row["revision"] += 1
            if form["expected_revision"] != row["revision"]:
                return self.error(409, "TASK_WORKSPACE_REVISION_CONFLICT")
            row.update(revision=row["revision"] + 1, payload=form["payload"], summary=form["summary"])
        return httpx.Response(200, json=row)

    def upload(self, scope, operation_id, *, name, role, content, sha256):
        self.uploads.append(operation_id)
        receipt = ServiceFileReceipt(operation_id, f"file-{len(self.uploads)}", len(content), sha256, role, name)
        if len(self.uploads) == self.fail_upload:
            self.pending_operation = True
            if self.commit_before_failure:
                self.file_receipts[(tuple(scope.items()), operation_id)] = receipt
            raise httpx.ReadTimeout("fixture disconnected")
        self.file_receipts[(tuple(scope.items()), operation_id)] = receipt
        return receipt

    def receipt(self, scope, operation_id):
        if self.pending_operation:
            raise httpx.ReadTimeout("fixture cannot yet read receipt")
        return self.file_receipts.get((tuple(scope.items()), operation_id))


class Authority:
    def employee(self, request, brand, _app, _action):
        if request.headers.get("x-fixture-brand") != brand:
            raise HTTPException(403, "PERMISSION_DENIED")
        return request.headers.get("x-fixture-owner", "employee")

    def bind(self, request, task):
        return {"state": "ACTIVE", "binding_id": task["task_id"]}

    def devices(self, _brand, _app):
        return self

    def dispatch(self, _request, task):
        return "execution-" + task["task_id"]

    def lease(self, request, _task):
        if request.headers.get("authorization") != "Bearer fixture-device":
            raise HTTPException(403, "PERMISSION_DENIED")


@pytest.mark.parametrize("pilot", PILOTS, ids=("anf", "hco", "bape"))
@pytest.mark.parametrize("commit_before_failure", [True, False])
def test_new_process_recovers_original_receipt_and_progress(pilot, commit_before_failure, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    before_files = list(tmp_path.iterdir())
    tools = Core(commit_before_failure=commit_before_failure)
    authority = Authority()
    brand, app = pilot["brand_id"], pilot["application_id"]
    headers = {"X-Fixture-Brand": brand, "Idempotency-Key": "source", "X-P4-Filename": "fixture.xlsx"}
    workbook = Workbook()
    workbook.active.title = "plan"
    workbook.active.append(["Code", "Price"])
    buffer = BytesIO()
    workbook.save(buffer)
    original = buffer.getvalue()
    if pilot["tool"] == "anf":
        plan = {"activity_id": "P123", "sheets": ["plan"]}
        operation = "activity_review"
    else:
        plan = {"mapping": {"grain": "PLU", "sheet": "plan", "code_column": 1, "price_column": 2, "header_row": 1}}
        operation = "price_review"
    body = {**{k: v for k, v in pilot.items() if k != "brand"}, "operation": operation,
            "parameters": plan, "standard_sha256": sha256(original).hexdigest()}
    endpoint = PREFIX + "/tasks"

    def fresh_process():
        return TestClient(create_pilot_app(None, authority, PILOTS, service=tools, workspace_clients=tools.clients()))

    with fresh_process() as first:
        created = first.post(endpoint, json=body, headers=headers)
        assert created.status_code == 201, created.text
        tid = created.json()["task_id"]
        path = endpoint + "/" + tid
        attempt = first.put(path + "/original", content=original, headers=headers)
        assert attempt.status_code == 503, attempt.text
        pending = first.get(path, headers=headers).json()["file_archive"]["inputs"]
        assert pending["state"] == "PENDING"
        op_id = pending["files"][0]["operation_id"]
    tools.pending_operation = False
    with fresh_process() as second:
        assert second.post(endpoint, json=body, headers=headers).json()["task_id"] == tid
        assert second.get(path, headers={**headers, "X-Fixture-Owner": "other"}).status_code == 404
        assert second.get(path, headers={**headers, "X-Fixture-Brand": "other"}).status_code == 403
        retry = second.post(path + "/archive/retry", headers=headers)
        if commit_before_failure:
            assert retry.json()["state"] == "PREPARED"
            assert tools.uploads == [op_id]
        else:
            assert retry.status_code == 503
            state = second.get(path, headers=headers).json()["file_archive"]["inputs"]
            assert state["error"] == "FILE_RESUBMISSION_REQUIRED"
            assert second.put(path + "/original", content=original, headers=headers).status_code == 200
            assert tools.uploads == [op_id, op_id]
        dispatched = second.post(path + "/dispatch", headers=headers).json()
        assert dispatched["execution_id"] == "execution-" + tid
        tools.conflict = True
        agent = {"Authorization": "Bearer fixture-device"}
        assert second.post(path + "/progress", json={"revision": 1, "status": "RUNNING"}, headers=agent).status_code == 200
        assert second.post(path + "/progress", json={"revision": 1, "status": "RUNNING"}, headers=agent).status_code == 200
        if pilot["tool"] == "bape":
            output = b"sku,price\nfixture,12.00\n"
            output_hash = sha256(output).hexdigest()
            result = {
                "source_sha256": body["standard_sha256"], "output_sha256": output_hash,
                "output_size": len(output), "verification_result": "PASS", "matched_skus": 1,
                "different_skus": 0, "compared_skus": 1, "issues": 0, "input_rows": 1,
            }
            assert second.post(path + "/results", json={"result_id": "existing-result", "details": result},
                               headers=agent).status_code == 403
            uploaded_ops = tools.uploads.copy()
            uploaded = second.put(path + "/archive/output", content=output,
                                  headers={**agent, "X-P4-Sha256": output_hash, "X-P4-Filename": "output.csv"})
            assert uploaded.status_code == 403, uploaded.text
            assert tools.uploads == uploaded_ops
    tools.pending_operation = False
    with fresh_process() as third:
        detail = third.get(path, headers=headers).json()
        if pilot["tool"] == "bape":
            assert detail["state"] == "RUNNING"
            uploaded_ops = tools.uploads.copy()
            detail = third.post(path + "/archive/retry", headers=headers).json()
            assert detail["state"] == "RUNNING" and detail.get("review_outcome") is None
            assert not detail.get("result")
            assert detail["file_archive"]["output"]["files"] == []
            assert tools.uploads == uploaded_ops
        else:
            assert detail["state"] == "RUNNING"
        assert detail["progress_revision"] == 1
        saved = detail["file_archive"]["inputs"]["files"][0]
        assert saved["operation_id"] == op_id and saved["file_id"]
        listing = third.get(endpoint, params={"brand_id": brand, "application_id": app}, headers=headers).json()
        assert [item["task_id"] for item in listing["items"]] == [tid]
    assert list(tmp_path.iterdir()) == before_files
    serialized = json.dumps(deepcopy(tools.rows[(brand, app)][tid]))
    assert "content" not in serialized and original[:16].hex() not in serialized


def test_legacy_restore_keeps_task_key_revision_and_pending_operation(tmp_path):
    runtime = tmp_path / "legacy"
    local = LocalPilotState(runtime)
    pilot = PILOTS[0]
    task = local.create("employee", "stable-key", {**pilot, "pilot": 1})
    tid = task["task_id"]
    current = local.mutate(tid, lambda data: data.update(execution_id="existing-lease"))
    local.archive.stage(tid, "inputs", tid, [
        ArchiveFile("original", "frozen_plan_source", "fixture.xlsx", "binary/octet-stream", b"legacy-data"),
    ])
    op = local.snapshot(current)["inputs"]["files"][0]["operation_id"]
    local.close()
    database = runtime / "tasks.sqlite"
    with database.open("rb") as source:
        digest = file_digest(source, "sha256").hexdigest()

    with pytest.raises(ValueError, match="PILOT_SNAPSHOT_HASH_MISMATCH"):
        read_snapshot(database, "0" * 64)
    rows = read_snapshot(database, digest)
    assert len(rows) == 1 and rows[0].task["legacy_revision"] == current["revision"]
    tools = Core(commit_before_failure=False)
    services = ServiceFileArchive(tools)
    state = CorePilotState(tools.clients())
    shops = {(pilot["brand_id"], pilot["application_id"], pilot["shop_id"]): ("anf", "ANF")}
    with pytest.raises(ValueError, match="LEGACY_PILOT_SCOPE_NOT_ENROLLED"):
        restore_task(rows[0], state, services, {})
    saved = restore_task(rows[0], state, services, shops)
    assert restore_task(rows[0], state, services, shops) == saved
    assert saved["task_id"] == tid and saved["execution_id"] == "existing-lease"
    pending = state.snapshot(saved)["inputs"]
    assert pending["state"] == "PENDING" and pending["files"][0]["operation_id"] == op
    assert "legacy-data" not in json.dumps(saved)
    state.mutate(tid, lambda data: data.update(progress_revision=1))
    with pytest.raises(HTTPException, match="LEGACY_PILOT_IMPORT_CONFLICT"):
        restore_task(rows[0], state, services, shops)

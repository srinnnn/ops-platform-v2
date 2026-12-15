"""Synthetic transport tests, with injected engines; no company data or live engine claim."""
import base64
import json
from datetime import datetime, timedelta, timezone
from time import monotonic, sleep
from io import BytesIO
from functools import cache
from urllib.parse import quote

import httpx
import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook

from p4 import brand_review
from p4.platform import digest
from p4.core_files import ServiceFileReceipt
from p4.pilot import create_pilot_app
from p4.pilot_authority import PilotAuthority
from p4.pilot_state import projection
from p4.web_authority import SESSION, CSRF

ORIGIN = "https://synthetic.test"
SCOPES = [dict(tool=t, brand=b, brand_id=t, shop_id=t + "-shop", application_id="p4-" + t + "-review",
               **({"merchant_subject": "三星法绅", "external_shop": {"code": "GG01", "native_id": "19507", "name": "微信小程序RD BP"}} if t == "rapido" else {}))
          for t, b in (("rapido", "RAPIDO"), ("columbia", "Columbia"))]
WRITE = {"Origin": ORIGIN, "X-CSRF-Token": "synthetic-csrf", "Idempotency-Key": "one"}


class Files:
    def __init__(self):
        self.receipts, self.data, self.names = {}, {}, []
        self.pending = False
        self.http = httpx.Client(base_url=ORIGIN, transport=httpx.MockTransport(lambda r: httpx.Response(201)))

    def workload_bearer(self):
        return "synthetic-workload"

    def receipt(self, scope, operation_id):
        return self.receipts.get(operation_id)

    def upload(self, scope, operation_id, role, name, content, sha256):
        if self.pending:
            raise httpx.ReadTimeout("synthetic receipt unknown")
        receipt = ServiceFileReceipt(operation_id, "file" + operation_id, len(content), sha256, role, name)
        self.receipts[operation_id], self.data[operation_id] = receipt, content
        self.names.append(name)
        return receipt

    def read_original(self, scope, operation_id, **expected):
        return self.data[operation_id]


@pytest.fixture
def setup(tmp_path, monkeypatch):
    files = Files()
    calls = []
    executions, claim_receipts = {}, {}
    workspace = [None]
    def core(req):
        employee = "other" if "other" in req.headers.get("cookie", "") else "employee"
        if req.url.path.endswith("/me"):
            return httpx.Response(200, json={"employee_id": employee})
        if req.url.path.endswith("/me/permissions"):
            return httpx.Response(200, json={"employee_id": employee, "brand_id": req.url.params["brand_id"],
                "permissions": [{"module_id": "P4", "application_id": req.url.params["application_id"], "action": a}
                                for a in ("view", "execute", "file.upload")]})
        if "/service-task-bindings/" in req.url.path:
            return httpx.Response(200, json={"state": "ACTIVE", "binding_id": "synthetic-binding"})
        prefix = '/api/core/v1/service-task-workspaces/P4/p4-columbia-review/columbia/'
        if req.url.path.startswith(prefix):
            assert req.headers['authorization'] == 'Bearer synthetic-workspace'
            suffix = req.url.path[len(prefix):]
            if suffix == 'execution-claims':
                key = req.headers['Idempotency-Key']
                if key not in claim_receipts:
                    queued = next((value for value in executions.values() if value['dispatch_state'] == 'QUEUED'), None)
                    if queued is None:
                        return httpx.Response(200, json={'execution': None})
                    queued.update(dispatch_state='RUNNING', revision=2, lease_id='synthetic-lease',
                        fencing_token=1, lease_expires_at=(datetime.now(timezone.utc) + timedelta(seconds=120)).isoformat())
                    claim_receipts[key] = dict(queued)
                return httpx.Response(200, json={'execution': claim_receipts[key]})
            tid = suffix.split('/')[1]
            if req.method == 'POST' and suffix.endswith('/execution'):
                body = json.loads(req.content)
                assert body['expected_revision'] == workspace[0].state.get(tid)['revision']
                executions[tid] = {'task_id': tid, 'execution_id': 'service-' + tid,
                    'source_application': 'ops-p4-review', 'revision': 1, 'dispatch_state': 'QUEUED',
                    'workspace_revision': body['expected_revision'] + 1}
                return httpx.Response(202, json=executions[tid])
            if suffix.endswith('/reports'):
                body = json.loads(req.content); current = executions[tid]
                assert body['execution_id'] == current['execution_id']
                assert body['expected_revision'] == current['revision']
                assert body['lease_id'] == current['lease_id'] and body['fencing_token'] == current['fencing_token']
                current.update(dispatch_state=body['status'], revision=current['revision'] + 1,
                    result_ref=body.get('result_ref'), error_code=body.get('error_code'))
                return httpx.Response(200, json=current)
            if tid not in executions:
                return httpx.Response(404, json={'error': {'code': 'RESOURCE_NOT_FOUND'}})
            return httpx.Response(200, json=executions[tid])
        return httpx.Response(404)
    authority = PilotAuthority(ORIGIN, ORIGIN, files, httpx.MockTransport(core))
    app = create_pilot_app(tmp_path, authority, SCOPES, service=files, enrolled_review_profile=True)
    workspace[0] = app.state.pilot
    from platform_task_workspace import TaskWorkspaceClient
    service_http = httpx.Client(base_url=ORIGIN + '/api/core/v1/', transport=httpx.MockTransport(core))
    app.state.pilot.state.clients = {('columbia', 'p4-columbia-review'): TaskWorkspaceClient(
        service_http, 'P4', 'p4-columbia-review', 'columbia', lambda: 'synthetic-workspace')}
    def engine(name, *args):
        calls.append((name, args))
        if name == "preview_columbia":
            return {"sheet": "Sheet", "column": "A", "rows": 1}
        if name == "summarize_review":
            return {"outcome": "UNKNOWN" if args[1].get("pending") else "PASS", "complete": not args[1].get("pending")}
        if args[0] == "coupon" and name == "review_rapido":
            saved = args[2].get("reviews", {})
            return {"pending": "C1" not in saved, "records": [{"key": "C1", "data": "original-data-fingerprint",
                "rules": "original-rule-fingerprint", "status": saved.get("C1", {}).get("status", "pending")}]}
        return {"records": [{"status": "PASS"}]}
    monkeypatch.setattr(brand_review, "engine", engine)
    with TestClient(app, base_url=ORIGIN, cookies={SESSION: "synthetic-session", CSRF: "synthetic-csrf"}) as client:
        yield app, client, files, calls
    service_http.close()


@cache
def xlsx():
    book = Workbook(); book.active.append(["synthetic", 1]); output = BytesIO(); book.save(output); book.close()
    return {"name": "synthetic.xlsx", "base64": base64.b64encode(output.getvalue()).decode()}


def create(client, operation="price"):
    values = {"price": {"price": xlsx()}, "listing_before": {"rules": xlsx()},
              "listing_after": {"listing": xlsx()}, "coupon": {}}[operation]
    standard = {"operation": operation, "files": values}
    if operation == "coupon":
        standard["coupon_ids"] = ["C1"]
    return client.post("/api/p4/v1/rapido/tasks", headers=WRITE, json={"brand_id": "rapido", "application_id": "p4-rapido-review",
                       "shop_id": "rapido-shop", "standard": standard})


def packet(task, **overrides):
    return {"task_id": task["task_id"], "standard_sha256": task["standard_sha256"], "collection_complete": True,
            "files": {"backend": xlsx()}, **overrides}



def coupon_identity(task):
    """Explicit fixture for successful coupon captures; never applied to negative requests."""
    return {"version": 1, "context_kind": "MERCHANT_GLOBAL",
            "source_url": "https://innoadmin.innourl.cn/inno/bonus.php", "subject_selector": ".login_brand",
            "subject_count": 1, "subject": "三星法绅", "coupon_ids": task["coupon_ids"],
            "expected_shop": {"internal_scope": task["shop_id"], "code": "GG01", "native_id": "19507", "name": "微信小程序RD BP"},
            "coupon_shop_scope": "UNKNOWN", "coupon_brand_scope": "UNKNOWN"}


def test_scope_idempotency_and_private_archive(setup):
    app, client, files, calls = setup
    first = create(client).json(); again = create(client)
    assert again.status_code == 201 and again.json()["task_id"] == first["task_id"]
    assert files.names == ["rapido-standard.json"]
    assert first["capture_request"]["task_id"] == first["task_id"]
    body = {"brand_id": "rapido", "application_id": "p4-columbia-review", "shop_id": "rapido-shop", "standard": {}}
    assert client.post("/api/p4/v1/rapido/tasks", headers=WRITE, json=body).status_code == 404
    assert not calls


@pytest.mark.parametrize("headers", [{}, {"Origin": ORIGIN, "X-CSRF-Token": "wrong", "Idempotency-Key": "one"}])
def test_csrf_denied(setup, headers):
    _, client, _, _ = setup
    assert client.post("/api/p4/v1/rapido/tasks", headers=headers, json={"brand_id": "rapido", "application_id": "p4-rapido-review", "shop_id": "rapido-shop", "standard": {}}).status_code in (403, 422)


def test_owner_resume_and_standard_binding(setup):
    _, client, _, _ = setup
    task = create(client).json(); path = "/api/p4/v1/rapido/tasks/" + task["task_id"] + "/resume"
    assert client.post(path, headers=WRITE).json()["task_id"] == task["task_id"]
    assert client.post(path, headers=WRITE, json={"operation": "coupon", "coupon_ids": ["C1"], "files": {}}).status_code == 409
    client.cookies.set(SESSION, "other")
    assert client.post(path, headers=WRITE).status_code == 404


@pytest.mark.parametrize("overrides", [{"task_id": "wrong"}, {"standard_sha256": "0" * 64}, {"collection_complete": False}, {"files": {}}, {"error": "failed"}])
def test_capture_rejects_invalid_binding_and_incomplete(setup, overrides):
    _, client, _, calls = setup
    task = create(client).json()
    response = client.post("/api/p4/v1/rapido/tasks/" + task["task_id"] + "/captures", headers=WRITE, json=packet(task, **overrides))
    assert response.status_code in (409, 422)
    assert not calls


def test_capture_evaluated_once_and_archived_separately(setup):
    app, client, files, calls = setup
    task = create(client).json(); path = "/api/p4/v1/rapido/tasks/" + task["task_id"] + "/captures"
    body = packet(task)
    files.pending = True
    response = client.post(path, headers=WRITE, json=body).json()
    assert response["review_outcome"] == "PASS" and response["state"] == "ARCHIVE_PENDING"
    files.pending = False
    response = client.post(path, headers=WRITE, json=body).json()
    assert response["state"] == "COMPLETED" and response["file_archive"]["state"] == "VERIFIED"
    assert len([c for c in calls if c[0] == "review_rapido"]) == 1
    assert files.names == ["rapido-standard.json", "rapido-review.json"]
    body["files"]["backend"]["name"] = "changed.xlsx"
    assert client.post(path, headers=WRITE, json=body).status_code == 409
    stored = app.state.pilot.require_tool(task["task_id"])
    assert projection({**stored, "_pilot_archive": app.state.pilot.state.snapshot(stored)})["operation"] == "price"


def test_unknown_engine_never_replayed(setup, monkeypatch):
    _, client, _, calls = setup
    task = create(client).json(); path = "/api/p4/v1/rapido/tasks/" + task["task_id"] + "/captures"
    def unavailable(*args):
        calls.append(args)
        raise HTTPException(503, "BRAND_ENGINE_UNAVAILABLE")
    from fastapi import HTTPException
    monkeypatch.setattr(brand_review, "engine", unavailable)
    body = packet(task)
    assert client.post(path, headers=WRITE, json=body).status_code == 503
    response = client.post(path, headers=WRITE, json=body)
    assert response.json()["review_outcome"] == "UNKNOWN" and len(calls) == 1


def test_columbia_coupon_preview_confirmation_capture_and_same_task(setup):
    _, client, _, calls = setup
    query = "?brand_id=columbia&shop_id=columbia-shop"
    body = {"mode": "coupon", "brand_xlsx": xlsx()["base64"], "sheet": "Sheet", "column": "A"}
    assert client.post("/api/p4/v1/columbia/tasks" + query, headers=WRITE, json=body).status_code == 422
    preview = client.post("/api/p4/v1/columbia/preview" + query, headers=WRITE, json=body).json()
    body.update(preview_sha256=preview["preview_sha256"], confirmed=True, selection=preview["preview"])
    task = client.post("/api/p4/v1/columbia/tasks" + query, headers=WRITE, json=body).json()
    assert task["state"] == "WAITING_FOR_CAPTURE"
    path = "/api/p4/v1/columbia/tasks/" + task["task_id"]
    assert client.post(path + "/resume", headers=WRITE, json=body).json()["task_id"] == task["task_id"]
    capture = {"task_id": task["task_id"], "standard_sha256": task["standard_sha256"], "collection_complete": True, "records": [{"synthetic": "data"}]}
    assert client.post(path + "/captures", headers=WRITE, json=capture).json()["state"] == "COMPLETED"
    assert any(c[0] == "review_columbia" for c in calls)


def test_columbia_web_requires_explicit_year_confirmation(setup):
    _, client, _, _ = setup
    path = "/api/p4/v1/columbia/tasks?brand_id=columbia&shop_id=columbia-shop"
    body = {"mode": "web", "brand_xlsx": xlsx()["base64"], "year": "2026"}
    assert client.post(path, headers=WRITE, json=body).status_code == 422
    body["year"] = 2026
    assert client.post(path, headers=WRITE, json=body).status_code == 422
    body["confirmed"] = True
    assert client.post(path, headers=WRITE, json=body).json()["state"] == "WAITING_FOR_CAPTURE"


def test_rapido_coupon_complete_set_and_original_human_fingerprints(setup):
    _, client, _, calls = setup
    task = create(client, "coupon").json(); path = "/api/p4/v1/rapido/tasks/" + task["task_id"]
    capture = {"task_id": task["task_id"], "standard_sha256": task["standard_sha256"], "collection_complete": True,
               "records": [{"url": "https://synthetic.test/coupon?type_id=wrong", "fields": {}}]}
    assert client.post(path + "/captures", headers=WRITE, json=capture).status_code == 422
    capture["records"][0]["url"] = "https://synthetic.test/coupon?type_id=C1"
    capture["platform_identity"] = coupon_identity(task)
    result = client.post(path + "/captures", headers=WRITE, json=capture).json()
    assert result["review_outcome"] == "UNKNOWN" and result["state"] == "INCOMPLETE"
    review = {"standard_sha256": task["standard_sha256"], "capture_sha256": result["capture_sha256"], "expected_revision": 0,
              "reviews": [{"coupon_id": "C1", "status": "passed", "note": "synthetic review"}]}
    response = client.post(path + "/coupon-reviews", headers=WRITE, json=review).json()
    assert response["coupon_review_revision"] == 1 and response["review_outcome"] == "PASS"
    engine_calls = [c for c in calls if c[0] == "review_rapido"]
    assert engine_calls[-1][1][2]["reviews"]["C1"]["data"] == "original-data-fingerprint"
    assert client.post(path + "/coupon-reviews", headers=WRITE, json=review).status_code == 409


def test_device_coupon_context_save_and_result_require_current_lease(setup, monkeypatch):
    from fastapi import HTTPException
    app, client, _, _ = setup
    task = create(client, "coupon").json()
    tid = task["task_id"]
    path = "/api/p4/v1/rapido/tasks/" + tid
    app.state.pilot.changes(tid, {"execution_id": "synthetic-execution"})
    def lease(request, task_id):
        if request.headers.get("x-p4-lease-id") != "synthetic-lease":
            raise HTTPException(403, "DEVICE_LEASE_REQUIRED")
        return app.state.pilot.require_tool(task_id)
    monkeypatch.setattr(app.state.pilot, "leased", lease)
    headers = {"X-P4-Lease-Id": "synthetic-lease"}
    assert client.get(path + "/collector-result").status_code == 403
    context = client.get(path + "/collector-context", headers=headers).json()
    assert context["coupon_state"] == {"revision": 0, "capture_sha256": None, "rules": None, "records": [], "reviews": {}, "timeReview": None}
    body = {"task_id": tid, "standard_sha256": task["standard_sha256"], "collection_complete": True,
            "records": [{"url": "https://synthetic.test/coupon?type_id=C1", "fields": {}}]}
    body["platform_identity"] = coupon_identity(task)
    result = client.post(path + "/collector-captures", headers=headers, json=body).json()
    review = {"standard_sha256": task["standard_sha256"], "capture_sha256": result["capture_sha256"],
              "expected_revision": 0, "reviews": [{"coupon_id": "C1", "status": "passed", "note": "synthetic"}]}
    assert client.post(path + "/collector-coupon-reviews", json=review).status_code == 403
    saved = client.post(path + "/collector-coupon-reviews", headers=headers, json=review)
    assert saved.status_code == 200 and saved.json()["coupon_review_revision"] == 1
    assert client.post(path + "/collector-coupon-reviews", headers=headers, json=review).status_code == 409
    context = client.get(path + "/collector-context", headers=headers).json()
    assert context["coupon_state"]["revision"] == 1
    assert context["coupon_state"]["reviews"]["C1"]["data"] == "original-data-fingerprint"
    result = client.get(path + "/collector-result", headers=headers).json()
    assert result["review_result"]["result_sha256"] == digest(result["result"])
    assert result["result"]["outcome"] == "PASS"


def test_client_pass_never_overrides_server_unknown(setup):
    _, client, _, _ = setup
    task = create(client, "coupon").json()
    capture = {"task_id": task["task_id"], "standard_sha256": task["standard_sha256"],
               "collection_complete": True, "outcome": "PASS", "complete": True,
               "result": {"outcome": "PASS", "complete": True},
               "records": [{"url": "https://synthetic.test/coupon?type_id=C1", "fields": {}}]}
    capture["platform_identity"] = coupon_identity(task)
    response = client.post("/api/p4/v1/rapido/tasks/" + task["task_id"] + "/captures", headers=WRITE, json=capture)
    assert response.status_code == 200
    assert response.json()["review_outcome"] == "UNKNOWN"
    assert response.json()["result"]["complete"] is False


def sheet_file(sheets):
    book = Workbook()
    book.remove(book.active)
    for name, rows in sheets.items():
        ws = book.create_sheet(name)
        for row in rows:
            ws.append(row)
    output = BytesIO(); book.save(output); book.close()
    return {"name": "synthetic.xlsx", "base64": base64.b64encode(output.getvalue()).decode()}


def real_engine(monkeypatch):
    from p4 import brand_engines
    monkeypatch.setattr(brand_review, "engine", lambda name, *args: getattr(brand_engines, name)(*args))


def assert_summary(app, task, expected):
    stored = app.state.pilot.require_tool(task["task_id"])
    summary = projection({**stored, "_pilot_archive": app.state.pilot.state.snapshot(stored)})
    assert summary["summary_version"] == "p4-review-v2"
    assert summary["identity"]["employee_id"] == "employee"
    assert summary["identity"]["operation"] == task["operation"]
    fact = summary["review_result"]
    assert fact["producer"] == "FUNCTIONS" and fact["outcome"] == expected
    assert fact["standard_sha256"] == task["standard_sha256"]
    assert fact["capture_sha256"] == task["capture_sha256"]
    assert fact["result_sha256"] == digest(task["result"])
    assert summary["created_at"] and summary["updated_at"]
    assert summary["timing"]["executionMs"] >= 0 and summary["timing"]["deliveryMs"] >= 0
    assert summary["executionFinishedAt"] and summary["deliveryFinishedAt"]


@pytest.mark.parametrize("operation,variant", [("legacy", "PASS"), ("fixed-price", "PASS"),
    ("fixed-price-custom", "PASS"), ("membership", "PASS"), ("direct", "PASS"),
    ("membership", "FAIL"), ("direct", "FAIL"), ("membership", "UNKNOWN"), ("direct", "UNKNOWN")])
def test_columbia_original_http_all_historical_modes(setup, monkeypatch, operation, variant):
    app, client, _, _ = setup
    real_engine(monkeypatch)
    body = {"mode": operation, "all_sizes_confirmed": True}
    if operation == "legacy":
        body["files"] = {
            "brand": sheet_file({"1017-1018社群选品": [["SAP#", "SAP Style", "活动价"], ["1234567001", "1234567", 80]]}),
            "platform": sheet_file({"Sheet0": [["商品ID", "商品编码", "商品名称", "SKUID", "规格值", "活动价"],
                                                  ["1", "1234567", "synthetic", "2", "001 黑色,S", 80]]})}
    elif operation in ("fixed-price", "fixed-price-custom"):
        body["files"] = {
            "brand": sheet_file({"商品清单": [["SKU", "JDE Style", "JDE SKU", "D11申请价"], ["1234567001", "AB1234", "AB1234001", 80]]}),
            "platform": sheet_file({"Sheet0": [["商品ID", "商品编码", "商品名称", "SKUID", "规格值", "一口价", "错误信息"],
                                                  ["1", "1234567", "AB1234", "2", "001 黑色,S", 80, ""]]})}
        if operation == "fixed-price-custom":
            body.update(brand_price_column="D", platform_price_column="F")
    elif operation == "membership":
        body.update(brand_sheet="scope", files={
            "brand": sheet_file({"scope": [["Material SKU", "SKU", "Description"], ["1234567001", "AB1234001", "synthetic"]]}),
            "platform": sheet_file({"Sheet0": [["商品ID", "商品编码", "商品名称", "错误信息"], ["1", "1234567", "AB1234", ""]]}),
            "master": sheet_file({"Sheet0": [["在售商品id", "商品编码", "SKUID", "规格编码"], ["1", "1234567", "2", "1234567001-S"]]})})
    else:
        body.update(brand_sheet="first", brand_price_column="C", second_sheet="second", second_price_header="单价", files={
            "brand": sheet_file({"first": [["SAP", "SKU", "价格"], ["1234567001", "AB1234001", 80]]}),
            "second": sheet_file({"second": [["Material SKU", "SKU", "单价"], ["1234567001", "AB1234001", 80]]}),
            "platform": sheet_file({"Sheet0": [["商品ID", "商品编码", "商品名称", "SKUID", "规格值", "活动价", "错误信息"],
                                                  ["1", "1234567", "AB1234", "2", "001 黑色,S", 80, ""]]}),
            "master": sheet_file({"Sheet0": [["在售商品id", "商品名称", "商品编码", "SKUID", "规格编码", "规格组合"],
                                                ["1", "AB1234", "1234567", "2", "1234567001-S", "001 黑色.S"]]})})
    if variant != "PASS":
        if operation == "direct":
            rows = [["商品ID", "商品编码", "商品名称", "SKUID", "规格值", "活动价", "错误信息"]]
            if variant == "FAIL":
                rows.append(["1", "1234567", "AB1234", "2", "001 黑色,S", 81, ""])
        else:
            rows = [["商品ID", "商品编码", "商品名称", "错误信息"]]
            if variant == "FAIL":
                rows.append(["1", "1234567", "AB1234", ""])
                body["files"]["brand"] = sheet_file({"scope": [["Material SKU", "SKU", "Description"],
                    ["7654321001", "AB9999001", "different"]]})
        body["files"]["platform"] = sheet_file({"Sheet0": rows})
    query = "?brand_id=columbia&shop_id=columbia-shop"
    if operation not in ("legacy", "fixed-price"):
        preview = client.post("/api/p4/v1/columbia/preview" + query, headers=WRITE, json=body)
        assert preview.status_code == 200, preview.text
        body.update(preview_sha256=preview.json()["preview_sha256"], selection_confirmed=True)
    response = client.post("/api/p4/v1/columbia/tasks" + query, headers=WRITE, json=body)
    assert response.status_code == 201, response.text
    task = response.json()
    assert task['state'] == 'PREPARED' and not task.get('review_started')
    path = '/api/p4/v1/tasks/' + task['task_id']
    submitted = client.post(path + '/dispatch', headers=WRITE)
    assert submitted.status_code == 200, submitted.text
    deadline = monotonic() + 30
    while True:
        task = client.get(path).json()
        if task.get('execution_state') in ('EXECUTION_COMPLETED', 'FAILED'):
            break
        assert monotonic() < deadline
        sleep(.02)
    assert task["state"] == ('FAILED' if variant == 'UNKNOWN' else 'COMPLETED')
    if operation == "direct" and variant == "PASS":
        assert task["result"]["summary"]["status"] == "已核对价格全部一致", task["result"]
    assert task["review_outcome"] == variant, task["result"]
    assert task["parameters"]["confirmed"] is True
    assert_summary(app, task, task["review_outcome"])
    assert task["collection"] == {"state": "NOT_REQUIRED", "complete": None, "recordCount": None, "fileCount": None}
    resumed = client.post("/api/p4/v1/columbia/tasks/" + task["task_id"] + "/resume", headers=WRITE)
    assert resumed.status_code == 200 and resumed.json()["task_id"] == task["task_id"]


@pytest.mark.parametrize("operation", ["price", "listing_before", "listing_after", "coupon"])
def test_rapido_original_http_all_modes_and_server_fail(setup, monkeypatch, operation):
    app, client, _, _ = setup
    real_engine(monkeypatch)
    standard = {"operation": operation, "files": {}}
    backend = sheet_file({"backend": [["款号", "SKU", "吊牌价", "售价", "促销价（元）"], ["TEST001", "001", 100, 81, 81]]})
    capture = {"collection_complete": True, "outcome": "PASS", "result": {"outcome": "PASS"}, "files": {"backend": backend}}
    if operation in ("price", "listing_after"):
        standard["files"]["price"] = sheet_file({"price": [["SPU", "商品货号", "吊牌价", "页面价", "销售价", "促销价/换购价"], ["TEST001", "TEST001", 100, 80, 100, 80]]})
    elif operation == "listing_before":
        standard["files"]["rules"] = sheet_file({"颜色编码&规格值": [[""], [""], ["规则"]],
            "尺码编码&规格值": [[""], [""], [""], ["规则"]], "商品所属分类id": [[""], [""], ["规则"]]})
        capture["files"] = {"processed": sheet_file({"加工": [["商家编码", "货号", "年度", "颜色", "颜色2", "尺寸", "尺寸2", "尺寸2", "吊牌价", "标题", "所属分类", "所属分类2", "性别"], ["INVALID", "TEST001"]]})}
    else:
        standard["coupon_ids"] = ["123"]
        capture = {"collection_complete": True, "outcome": "PASS", "records": [{
            "url": "https://innoadmin.innourl.cn/inno/bonus.php?act=edit&type_id=123", "fields": {"优惠券类型": "满减券", "优惠券名称": "SYNTHETIC"}, "pageSchema": []}]}
    response = client.post("/api/p4/v1/rapido/tasks", headers=WRITE, json={"brand_id": "rapido", "application_id": "p4-rapido-review", "shop_id": "rapido-shop", "standard": standard})
    assert response.status_code == 201, response.text
    task = response.json()
    assert task["review_result"]["outcome"] == "UNKNOWN" and task["collection"]["recordCount"] is None
    assert task["coupon_ids"] == standard.get("coupon_ids", [])
    capture.update(task_id=task["task_id"], standard_sha256=task["standard_sha256"])
    if operation == "coupon":
        capture["platform_identity"] = coupon_identity(task)
    response = client.post("/api/p4/v1/rapido/tasks/" + task["task_id"] + "/captures", headers=WRITE, json=capture)
    assert response.status_code == 200, response.text
    result = response.json()
    expected = "FAIL" if operation in ("price", "listing_after") else "UNKNOWN"
    assert result["review_outcome"] == expected
    assert_summary(app, result, expected)


@pytest.mark.parametrize("operation", ["web", "coupon"])
def test_columbia_original_http_collection_modes(setup, monkeypatch, operation):
    app, client, _, _ = setup
    real_engine(monkeypatch)
    query = "?brand_id=columbia&shop_id=columbia-shop"
    body = {"mode": operation, "confirmed": True}
    if operation == "web":
        body.update(year=2026, files={"brand": sheet_file({name: [["title"], ["日期", "发布时间", "分类", "投放社群", "参考文案"],
            ["11/19", "09:00", "type", name, "SYNTHETIC"]] for name in ("排期-正价", "排期-奥莱")})})
        records = [{"id": "123", "name": "1119正价", "start": "2026-11-19", "end": "2026-11-19", "speech": "SYNTHETIC", "status": "生效中"}]
    else:
        body.update(sheet="coupon", column="A", files={"brand": sheet_file({"coupon": [["JDE Style"], ["AB1234"]]})})
        preview = client.post("/api/p4/v1/columbia/preview" + query, headers=WRITE, json=body)
        assert preview.status_code == 200, preview.text
        body.update(preview_sha256=preview.json()["preview_sha256"], selection_confirmed=True)
        records = [dict(id=cid, name=name, complete=True, mode="全部商品", products=[], usage_rules_text=text)
            for cid, name, text in (("68114886", "满2000减200", "满2000减200元券，单笔订单实付满2000元及以上可使用。"),
                                     ("68116882", "满1000减100", "满1000减100元券，单笔订单实付满1000元及以上可使用。"))]
    created = client.post("/api/p4/v1/columbia/tasks" + query, headers=WRITE, json=body)
    assert created.status_code == 201, created.text
    task = created.json()
    assert task["state"] == "WAITING_FOR_CAPTURE"
    packet = {"task_id": task["task_id"], "standard_sha256": task["standard_sha256"],
              "collection_complete": True, "records": records, "result": {"outcome": "FAIL"}}
    response = client.post("/api/p4/v1/columbia/tasks/" + task["task_id"] + "/captures", headers=WRITE, json=packet)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["review_outcome"] == "PASS"
    assert result["collection"] == {"state": "COMPLETE", "complete": True, "recordCount": len(records), "fileCount": 0}
    assert_summary(app, result, "PASS")


def test_leased_collector_dispatch_context_capture_and_reject(setup, monkeypatch):
    from fastapi import HTTPException
    app, client, _, calls = setup
    checked = []
    class Devices:
        def claim_service_execution(self, client, key):
            # The simultaneous Columbia service poll has no offline work in this fixture.
            return {"execution": None}

        def read_execution(self, request, task):
            if not any(item[0] == 'dispatch' for item in checked):
                return None
            return {'task_id': task['task_id'], 'execution_id': 'synthetic-execution',
                    'source_application': 'ops-p4-review', 'revision': 1, 'dispatch_state': 'QUEUED'}
        def dispatch(self, request, task):
            checked.append(("dispatch", task["tool"]))
            return "synthetic-execution"
        def lease(self, request, task):
            if request.headers.get("x-p4-lease-id") != "synthetic-lease":
                raise HTTPException(403, "DEVICE_LEASE_REQUIRED")
            checked.append(("lease", task["task_id"]))
    monkeypatch.setattr(app.state.pilot.authority, "devices", lambda brand, application: Devices())
    task = create(client).json()
    path = "/api/p4/v1/rapido/tasks/" + task["task_id"]
    dispatched = client.post(path + "/dispatch", headers=WRITE)
    assert dispatched.status_code == 200 and dispatched.json()["execution_id"] == "synthetic-execution"
    assert client.post(path + "/dispatch", headers=WRITE).status_code == 200
    assert len([row for row in checked if row[0] == "dispatch"]) == 1
    headers = {"X-P4-Lease-Id": "synthetic-lease"}
    assert client.get(path + "/collector-context").status_code == 403
    context = client.get(path + "/collector-context", headers=headers)
    assert context.status_code == 200, context.text
    assert "parameters" not in context.json() and "files" not in context.json()
    assert len(context.json()["standard_files"]) == 1
    body = packet(task)
    assert client.post(path + "/collector-captures", json=body).status_code == 403
    assert not calls
    result = client.post(path + "/collector-captures", headers=headers, json=body)
    assert result.status_code == 200 and result.json()["review_outcome"] == "PASS"
    assert client.get(path.replace("rapido", "columbia") + "/collector-context", headers=headers).status_code == 404
    assert client.post(path + "/dispatch", headers=WRITE).status_code == 409


@pytest.mark.parametrize("role", ["listing", "price", "commission", "follow"])
def test_post_accepts_each_original_evidence_role_without_price(setup, monkeypatch, role):
    app, client, _, _ = setup
    real_engine(monkeypatch)
    rows = {
        "listing": [["商品货号", "SKU", "商品名称"], ["TEST001", "001", "SYNTHETIC"]],
        "price": [["商品货号", "销售价", "促销价/换购价"], ["TEST001", 100, 80]],
        "commission": [["商品货号", "一次分成比例", "二次直接分成比例", "二次间接分成比例", "二级自购二次直接分成比例", "二级自购二次间接分成比例"],
                       ["TEST001", 0.05, 0, 0, 0, 0]],
        "follow": [["商品货号", "积分抵扣", "允许使用储值", "允许使用优惠券", "允许使用红包"], ["TEST001", 1, "", "", ""]],
    }
    standard = {"operation": "listing_after", "files": {role: sheet_file({role: rows[role]})}}
    response = client.post("/api/p4/v1/rapido/tasks", headers=WRITE, json={"brand_id": "rapido",
        "application_id": "p4-rapido-review", "shop_id": "rapido-shop", "standard": standard})
    assert response.status_code == 201, response.text
    task = response.json()
    backend = sheet_file({"backend": [["款号", "SKU", "商品名称", "吊牌价", "促销价", "一次提成比例",
        "二次直接提成比例", "二次间接提成比例", "新规则直接提成比例", "新规则间接提成比例", "积分抵扣"],
        ["TEST001", "001", "SYNTHETIC", 100, 80, 0.05, 0, 0, 0, 0, "跟随规则"]]})
    result = client.post("/api/p4/v1/rapido/tasks/" + task["task_id"] + "/captures", headers=WRITE,
                         json=packet(task, files={"backend": backend}))
    assert result.status_code == 200, result.text
    assert result.json()["review_outcome"] == "PASS", result.text
    assert_summary(app, result.json(), "PASS")


def test_post_requires_at_least_one_evidence_table():
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as error:
        brand_review.standard("rapido", {"operation": "listing_after", "files": {}})
    assert error.value.detail == "REQUIRED_REVIEW_FILES"


@pytest.mark.parametrize("one", ["跟随规则", "允许", "可使用"])
@pytest.mark.parametrize("zero", ["", "不允许", "不可用", "不使用"])
def test_post_mapping_accepts_only_original_select_options(one, zero):
    frozen, _ = brand_review.standard("rapido", {"operation": "listing_after", "files": {"follow": xlsx()},
                                                "mapping": {"1": one, "0": zero}})
    assert frozen["parameters"]["mapping"] == ({"1": one, "0": zero} if zero else {"1": one})


@pytest.mark.parametrize("mapping", [None, [], {"2": "允许"}, {"1": "是"}, {"1": ""}, {"0": "否"},
                                     {"0": 0}, {"1": True}, {"0": {"meaning": "不允许"}}])
def test_post_mapping_rejects_unknown_meanings(mapping):
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as error:
        brand_review.standard("rapido", {"operation": "listing_after", "files": {"follow": xlsx()}, "mapping": mapping})
    assert error.value.detail == "INVALID_FOLLOW_MAPPING"


@pytest.mark.parametrize("mapping,expected", [(None, "UNKNOWN"), ({"1": "跟随规则", "0": ""}, "UNKNOWN"),
    ({"1": "允许", "0": "不允许"}, "PASS"), ({"1": "可使用", "0": "不可用"}, "FAIL")])
def test_post_mapping_is_frozen_and_computed_on_server(setup, monkeypatch, mapping, expected):
    app, client, _, _ = setup
    real_engine(monkeypatch)
    standard = {"operation": "listing_after", "files": {"follow": sheet_file({"follow": [
        ["商品货号", "积分抵扣", "允许使用储值", "允许使用优惠券", "允许使用红包"], ["TEST001", 0, 1, "", ""]]})}}
    if mapping is not None:
        standard["mapping"] = mapping
    response = client.post("/api/p4/v1/rapido/tasks", headers=WRITE, json={"brand_id": "rapido",
        "application_id": "p4-rapido-review", "shop_id": "rapido-shop", "standard": standard})
    assert response.status_code == 201, response.text
    task = response.json()
    assert task["parameters"].get("mapping") == (None if mapping is None else {k: v for k, v in mapping.items() if v})
    backend = sheet_file({"backend": [["款号", "SKU", "积分抵扣", "使用储值"],
        ["TEST001", "001", "不允许", "允许"]]})
    response = client.post("/api/p4/v1/rapido/tasks/" + task["task_id"] + "/captures", headers=WRITE,
        json=packet(task, files={"backend": backend}, outcome="PASS"))
    assert response.status_code == 200, response.text
    assert response.json()["review_outcome"] == expected, response.text
    assert_summary(app, response.json(), expected)


@pytest.mark.parametrize("complete", ["missing", None, False, 0, 1, "true"])
@pytest.mark.parametrize("device", [False, True])
@pytest.mark.parametrize("operation", ["price", "listing_before", "listing_after", "coupon"])
def test_capture_requires_explicit_true_before_engine_or_collection_fact(setup, monkeypatch, complete, device, operation):
    app, client, _, calls = setup
    task = create(client, operation).json()
    if device:
        app.state.pilot.changes(task["task_id"], {"execution_id": "synthetic-execution"})
        monkeypatch.setattr(app.state.pilot, "leased", lambda request, tid: app.state.pilot.require_tool(tid))
    body = packet(task)
    if complete == "missing":
        body.pop("collection_complete")
    else:
        body["collection_complete"] = complete
    suffix = "/collector-captures" if device else "/captures"
    response = client.post("/api/p4/v1/rapido/tasks/" + task["task_id"] + suffix, headers=WRITE, json=body)
    assert response.status_code == 422 and response.json()["detail"] == "CAPTURE_INCOMPLETE"
    assert not calls
    saved = app.state.pilot.public(app.state.pilot.require_tool(task["task_id"]))
    assert saved["review_result"]["outcome"] == "UNKNOWN"
    assert saved["collection"]["complete"] is None and saved.get("capture_sha256") is None


def test_coupon_identity_configuration_missing_rejects_before_task_collection(setup):
    app, client, files, calls = setup
    key = ("rapido", "p4-rapido-review", "rapido-shop")
    app.state.pilot.scopes[key] = {k: v for k, v in app.state.pilot.scopes[key].items()
                                   if k not in {"merchant_subject", "external_shop"}}
    response = create(client, "coupon")
    assert response.status_code == 503 and response.json()["detail"] == "COLLECTOR_IDENTITY_NOT_CONFIGURED"
    assert not calls and not files.names


@pytest.mark.parametrize("change", [None, {"subject": "其他主体"}, {"coupon_ids": ["other"]},
                                    {"expected_shop": {"internal_scope": "rapido-shop", "code": "other", "native_id": "19507", "name": "微信小程序RD BP"}},
                                    {"coupon_shop_scope": "VERIFIED"}])
def test_coupon_capture_identity_missing_or_mismatched_never_calls_engine(setup, change):
    app, client, _, calls = setup
    task = create(client, "coupon").json()
    body = {"task_id": task["task_id"], "standard_sha256": task["standard_sha256"], "collection_complete": True,
            "records": [{"url": "https://innoadmin.innourl.cn/inno/bonus.php?act=edit&type_id=C1", "fields": {}}]}
    if change is not None:
        body["platform_identity"] = {**coupon_identity(task), **change}
    response = client.post("/api/p4/v1/rapido/tasks/" + task["task_id"] + "/captures", headers=WRITE, json=body)
    assert response.status_code == (422 if change is None else 409)
    assert not calls
    current = app.state.pilot.require_tool(task["task_id"])
    assert not current.get("review_started") and current.get("capture_sha256") is None

"""Daily workbooks against a scoped Core workspace, with no NAS or live credentials."""
import hashlib
from datetime import datetime
from decimal import Decimal
import io
import json
from urllib.parse import unquote
from zipfile import ZIP_DEFLATED, ZipFile

import httpx
from fastapi.testclient import TestClient
from openpyxl import Workbook
import pytest

from p4.af_hco.daily.domain import APPLICATION_ID, store_for_brand
from p4.af_hco.daily.daily_inputs import TRAFFIC_HEADERS
from p4.af_hco.daily.daily_trade import ORDER_HEADERS, REFUND_HEADERS
from p4.af_hco.domain import BRAND_IDS, BRAND_SHOPS
from p4.af_hco.sit_runtime import create_sit_app
from p4.af_hco.tests.test_af_hco_review import sit_env, PUBLIC
from p4.web_auth import SESSION_COOKIE, CSRF_COOKIE

AUTHORITY = {bid: ("A" if brand == "ANF" else "B") * 43 for brand, bid in BRAND_IDS.items()}


class CoreFixture:
    def __init__(self):
        self.tasks = {}
        self.archives = {}
        self.commits = []
        self.fail_after = None

    @staticmethod
    def error(status, code):
        return httpx.Response(status, json={"error": {"code": code}})

    def __call__(self, request):
        path = request.url.path.removeprefix("/api/core/v1/")
        if path.startswith("service-task-workspaces/"):
            _, module, app, brand, segment, *tail = path.split("/")
            assert (module, app, segment) == ("P1", APPLICATION_ID, "tasks")
            if request.headers["Authorization"] != f"Bearer {AUTHORITY[brand]}":
                return self.error(403, "TASK_WORKSPACE_SCOPE_NOT_AUTHORIZED")
            assert "cookie" not in request.headers
            if len(tail) > 1:
                return self.archive(request, brand, tail)
            return self.workspace(request, brand, tail)
        employee = next(c.split("=", 1)[-1] for c in request.headers["cookie"].split("; ")
                        if c.startswith(SESSION_COOKIE + "="))
        if path == "me":
            return httpx.Response(200, json={"employee_id": employee})
        if path == "me/permissions":
            brand = request.url.params["brand_id"]
            assert request.url.params["module_id"] == "P1" and request.url.params["application_id"] == APPLICATION_ID
            actions = ["view"] if employee == "viewer" else ["view", "execute", "file.upload", "file.download"]
            return httpx.Response(200, json={"employee_id": employee, "brand_id": brand, "permissions": [
                {"module_id": "P1", "application_id": APPLICATION_ID, "action": action} for action in actions
            ]})
        raise AssertionError(path)

    def workspace(self, request, brand, tail):
        if not tail:
            if request.method == "GET":
                return httpx.Response(200, json={"items": [doc for (scope, _), doc in self.tasks.items()
                    if scope == brand and doc["employee_id"] == request.url.params["employee_id"]],
                    "next_cursor": None})
            body = json.loads(request.content)
            for (scope, _), doc in self.tasks.items():
                if scope == brand and all(doc[key] == body[key] for key in ("employee_id", "idempotency_key")):
                    if doc["request_sha256"] != body["request_sha256"]:
                        return self.error(409, "TASK_WORKSPACE_IDEMPOTENCY_CONFLICT")
                    return httpx.Response(200, json=doc)
            doc = self.tasks[(brand, body["task_id"])] = {**body, "revision": 1}
            return httpx.Response(201, json=doc)
        doc = self.tasks.get((brand, tail[0]))
        if doc is None:
            return self.error(404, "TASK_WORKSPACE_NOT_FOUND")
        if request.method == "PUT":
            body = json.loads(request.content)
            if doc["revision"] != body.pop("expected_revision"):
                return self.error(409, "TASK_WORKSPACE_REVISION_CONFLICT")
            doc.update(body, revision=doc["revision"] + 1)
        return httpx.Response(200, json=doc)

    def archive(self, request, brand, tail):
        task_id, segment, operation_id, *suffix = tail
        assert segment == "files" and (brand, task_id) in self.tasks
        key = brand, task_id, operation_id
        row = self.archives.get(key)
        if request.method == "GET":
            if row is None:
                return self.error(404, "ARCHIVE_RECEIPT_NOT_FOUND")
            metadata, content = row
            return httpx.Response(200, json=metadata)
        assert request.method == "PUT" and row is None
        name = unquote(request.headers["content-disposition"].split("''", 1)[1])
        content = request.content
        digest = hashlib.sha256(content).hexdigest()
        assert request.headers["x-file-sha256"] == digest
        assert request.headers["x-file-size"] == str(len(content))
        metadata = {"file_id": f"artifact-{len(self.commits)}", "original_name": name,
                    "size": len(content), "sha256": digest, "file_role": request.headers["x-file-role"],
                    "scope": {"module_id": "P1", "brand_id": brand, "application_id": APPLICATION_ID, "task_id": task_id}}
        self.archives[key] = metadata, content
        self.commits.append(name)
        if name == self.fail_after:
            self.fail_after = None
            raise httpx.ReadTimeout("synthetic response lost after commit")
        return httpx.Response(201, json=metadata)


def xlsx(sheet, headings, records):
    buffer = io.BytesIO()
    book = Workbook()
    page = book.active
    page.title = sheet
    page.append(headings)
    for record in records:
        page.append(record)
    book.save(buffer)
    book.close()
    return buffer.getvalue()


def order(day):
    values = {
        "平台订单号": "synthetic-order", "订单行ID": "line-1", "商品编码": "sku-a", "平台商品ID": "item-a",
        "商品名称": "女装试验", "渠道用户id": "synthetic-buyer", "数量": 2, "买家实付金额": "90.20",
        "积分抵扣金额": "9.80", "成交金额": "100", "运费（整单）": 5, "应收款（整单）": 105,
        "支付时间": f"{day} 23:59:59", "自定义标签": '["小程序订单"]', "交易状态": "完成",
    }
    return [values[field] for field in ORDER_HEADERS]


def refund(brand):
    values = {
        "创建时间": datetime(2026, 10, 28), "退款单号": "refund-1", "订单编号": "synthetic-order",
        "售后单号": "after-1", "退款分类": "未发货仅退款", "平台对接码": "sku-a", "商品名称": "女装试验",
        "退款时间": datetime(2026, 10, 29, 9), "退款支付方式": "微信", "退款金额": "45.10",
        "退款数量": 1, "店铺编码": BRAND_SHOPS[brand],
    }
    return [values[field] for field in REFUND_HEADERS]


def sample(brand, refund_brand=None):
    current, prior = "2026-10-28", "2025-10-29"
    manifest = {"report_date": current, "confirmed_store": store_for_brand(brand), "files_complete": True,
                "current": {"traffic": [{"slot": "traffic", "sheet_name": "流量"}], "orders": "orders",
                            "refunds": ["refunds"], "refund_exported_at": "2026-10-29T10:00:00+08:00"},
                "prior": {"traffic": [{"slot": "prior-traffic", "sheet_name": "流量"}], "orders": "prior-orders"}}
    files = {slot: (f"{brand}-{slot}.xlsx", content) for slot, content in {
        "traffic": xlsx("流量", TRAFFIC_HEADERS, [[current, 100, 5, 10, 10, 3]]),
        "orders": xlsx("订单", ORDER_HEADERS, [order(current)]),
        "refunds": xlsx("退款单", REFUND_HEADERS, [refund(refund_brand or brand)]),
        "prior-traffic": xlsx("流量", TRAFFIC_HEADERS, [[prior, 50, 5, 10, 10, 3]]),
        "prior-orders": xlsx("订单", ORDER_HEADERS, [order(prior)]),
    }.items()}
    return manifest, files


@pytest.fixture
def portal(monkeypatch):
    env = sit_env()
    for brand, bid in BRAND_IDS.items():
        env[f"OPS_P1_{brand}_DAILY_WORKSPACE_SECRET"] = AUTHORITY[bid]
    core = CoreFixture()
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", lambda _, request: core(request))
    with TestClient(create_sit_app(env), cookies={SESSION_COOKIE: "owner", CSRF_COOKIE: "synthetic"},
                    headers={"Origin": PUBLIC, "X-CSRF-Token": "synthetic"}) as client:
        yield client, core


def base(brand="ANF"):
    return "/api/p1/v1/af-hco/daily/" + BRAND_IDS[brand]


def send(client, manifest, files, brand="ANF", preview=False, key="daily"):
    return client.post(base(brand) + ("/preview" if preview else "/reports"),
                       data={"manifest": json.dumps(manifest)}, files=files,
                       headers={"Idempotency-Key": key})


@pytest.mark.parametrize("brand", BRAND_IDS)
def test_report_and_retention(portal, brand):
    client, core = portal
    assert client.get("/api/health").json()["modules"] == ["af-hco-review", "af-hco-daily"]
    manifest, files = sample(brand)
    preview = send(client, manifest, files, brand, preview=True)
    assert preview.json()["state"] == "COMPLETED", preview.text
    assert not core.tasks and not core.archives
    core.fail_after = "daily-report.txt"
    response = send(client, manifest, files, brand)
    assert response.status_code == 200, response.text
    report = response.json()
    assert report["comparison_date"] == "2025-10-29"
    assert Decimal(report["summary"]["gross_sales"]) == Decimal("95.20")
    assert Decimal(report["summary"]["net_sales"]) == Decimal("50.10")
    assert "取消前，含运费" in report["report_text"]
    assert "YOY 暂无" in report["report_text"].split("取消后补充】")[1]
    assert len(core.commits) == len(files) + 1
    assert send(client, manifest, files, brand).json() == report
    assert len(core.commits) == len(files) + 1
    assert send(client, dict(manifest, include_rprl=True), files, brand).status_code == 409
    task_id = report["task_id"]
    listing = base(brand) + "/reports"
    path = listing + "/" + task_id
    assert client.get(listing).json()["items"][0]["summary"] == report["summary"]
    assert client.get(path).json() == report
    assert client.get(path + "/result").content == report["report_text"].encode()
    other = base("HCO" if brand == "ANF" else "ANF") + "/reports"
    assert not client.get(other).json()["items"]
    assert client.get(other + "/" + task_id).status_code == 404
    client.cookies.set(SESSION_COOKIE, "viewer")
    assert client.get(path).status_code == 404
    assert client.get(path + "/result").status_code == 403
    assert send(client, manifest, files, brand).status_code == 403
    assert send(client, manifest, files, brand, preview=True).status_code == 200
    client.cookies.set(SESSION_COOKIE, "owner")
    doc = core.tasks[BRAND_IDS[brand], task_id]
    assert doc["payload"]["task"]["retention_lifecycle"] == "TERMINAL"
    doc["retention_state"] = "DETAIL_PRUNED"
    doc["payload"] = {"retention_state": "DETAIL_PRUNED"}
    for item in (client.get(path).json(), client.get(listing).json()["items"][0]):
        assert item["retention_state"] == "DETAIL_PRUNED"
        assert item["summary"] == report["summary"]
        assert not {"report_text", "original_files", "result_file", "results"}.intersection(item)
    expired = client.get(path + "/result")
    assert expired.status_code == 410 and expired.json()["detail"] == "FILE_RETENTION_EXPIRED"


def test_partial_failed_and_limits(portal, monkeypatch):
    client, core = portal
    manifest, files = sample("ANF", "HCO")
    assert send(client, manifest, files, key="").status_code == 422
    assert send(client, dict(manifest, confirmed_store=store_for_brand("HCO")), files).status_code == 422
    assert not core.tasks
    failed = send(client, manifest, files).json()
    assert failed["state"] == "FAILED" and "店铺编码" in failed["error"]
    assert "result_file" not in failed and "report_text" not in failed
    files["refunds"] = ("empty.xlsx", xlsx("退款单", REFUND_HEADERS, []))
    files["prior-orders"] = ("broken.xlsx", b"broken")
    partial = send(client, manifest, files, key="broken").json()
    assert partial["state"] == "PARTIAL" and partial["report_text"]
    del manifest["prior"], files["prior-orders"], files["prior-traffic"]
    assert send(client, manifest, files, key="current").json()["state"] == "PARTIAL"
    del manifest["current"]["refunds"], manifest["current"]["refund_exported_at"], files["refunds"]
    assert send(client, manifest, files, key="missing").json()["state"] == "FAILED"
    monkeypatch.setattr("p4.af_hco.daily.workbooks.AF_HCO_SOURCE_EXPANDED_BYTES", 1000)
    assert send(client, manifest, files, preview=True).status_code == 413


def test_rprl_freight_once(portal):
    client, _ = portal
    manifest, files = sample("ANF")
    manifest["include_rprl"] = True
    del manifest["prior"], files["prior-orders"], files["prior-traffic"]
    manifest["current"]["prices"] = [dict(slot="price", sheet_name="价格", period_year=2026)]
    files["price"] = ("price.xlsx", xlsx("价格", ["Brand", "商品编号", "Price Flag", "生效时间"],
                                       [["ANF", "item-a", "RP", "10.1-10.31"], ["ANF", "item-b", "RL", "10.28-10.29"]]))
    first = order(manifest["report_date"])
    second = list(first)
    second[1:5] = ["line-2", "sku-b", "item-b", "男装试验"]
    files["orders"] = ("orders.xlsx", xlsx("订单", ORDER_HEADERS, [first, second]))
    current = send(client, manifest, files).json()["results"]["current"]
    assert current["gross_metrics"]["sales"] == "185.40"
    assert current["sales"] == "140.30"
    assert current["gender_sales"] == {"女": "45.10", "男": "90.20"}
    assert current["flag_sales"] == {"RP": "45.10", "RL": "90.20"}


def test_preview_rejects_unsafe_uploads_without_writes(portal, monkeypatch):
    client, core = portal
    manifest, files = sample("ANF")
    payload = io.BytesIO()
    with ZipFile(payload, "w", compression=ZIP_DEFLATED) as archive:
        archive.writestr("xl/worksheets/sheet1.xml", b" " * (1 << 20))
    compressed = dict(files, traffic=("traffic.xlsx", payload.getvalue()))
    assert send(client, manifest, compressed, preview=True).status_code == 413
    extras = {f"extra-{i}": ("extra.xlsx", b"data") for i in range(16)}
    assert send(client, manifest, {**files, **extras}, preview=True).status_code == 422
    monkeypatch.setattr("p4.af_hco.daily.workbooks.FORM_LIMIT", 1024)
    assert send(client, manifest, files, preview=True).status_code == 413
    assert not core.archives and not core.tasks


def test_invalid_prior_cutoff_keeps_current_and_manual_date(portal):
    client, _ = portal
    manifest, files = sample("ANF")
    manifest["comparison_date"] = "2025-10-29"
    manifest["prior"]["refunds"] = ["refunds"]
    response = send(client, manifest, files).json()
    assert response["state"] == "PARTIAL"
    assert "退款" in response["prior_error"]
    assert "2025/10/29" in response["report_text"]
    assert response["summary"]["net_sales"] == "50.10"

import hashlib
from copy import deepcopy
from datetime import datetime
from decimal import Decimal
import io
import json
from urllib.parse import unquote

import httpx
from fastapi.testclient import TestClient
from openpyxl import Workbook
import pytest

from p1_anf_daily.contract import APP_ID
from p1_anf_daily.engine.daily_inputs import TRAFFIC_HEADERS
from p1_anf_daily.engine.daily_trade import ORDER_HEADERS, REFUND_HEADERS
from p1_anf_daily.engine.domain import store_for_brand
from p1_anf_daily.worker import _create_app
from p1_platform.boundary import CoreBoundary, SESSION_COOKIE, CSRF_COOKIE
from p1_platform.workspace import DailyWorkspaces
from platform_task_workspace import TaskWorkspaceClient


AUTHORITY = {"store-anf": "A" * 43, "store-hco": "B" * 43}
REFUND_STORE_CODES = {"ANF": "fixture-anf-shop", "HCO": "fixture-hco-shop"}
ORIGIN = "https://portal.example.test"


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
            assert (module, app, segment) == ("P1", APP_ID, "tasks")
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
            assert request.url.params["module_id"] == "P1" and request.url.params["application_id"] == APP_ID
            actions = ["view"] if employee == "viewer" else ["view", "execute", "file.upload", "file.download"]
            return httpx.Response(200, json={"employee_id": employee, "brand_id": brand, "permissions": [
                {"module_id": "P1", "application_id": APP_ID, "action": action} for action in actions
            ]})
        fid = path.split("/")[1]
        entry = next((entry for entry in self.archives.values() if entry[0]["file_id"] == fid), None)
        assert entry is not None
        if path.endswith("/access-authorizations"):
            assert request.method == "POST"
            return httpx.Response(201, json={"file_id": fid, "authorization_id": "grant-fixture"})
        assert request.url.params["authorization_id"] == "grant-fixture"
        return httpx.Response(200, content=entry[1])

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
            if suffix == ["content"]:
                assert metadata["file_role"] == "original"
                return httpx.Response(200, content=content, headers={
                    "Content-Type": "application/octet-stream", "X-File-SHA256": metadata["sha256"],
                })
            return httpx.Response(200, json=metadata)
        assert request.method == "PUT" and row is None
        name = unquote(request.headers["content-disposition"].split("''", 1)[1])
        content = request.content
        digest = hashlib.sha256(content).hexdigest()
        assert request.headers["x-file-sha256"] == digest
        assert request.headers["x-file-size"] == str(len(content))
        metadata = {"file_id": f"artifact-{len(self.commits)}", "original_name": name,
                    "size": len(content), "sha256": digest, "file_role": request.headers["x-file-role"],
                    "scope": {"module_id": "P1", "brand_id": brand, "application_id": APP_ID, "task_id": task_id}}
        self.archives[key] = metadata, content
        self.commits.append(name)
        if name == self.fail_after:
            self.fail_after = None
            raise httpx.ReadTimeout("synthetic response lost after commit")
        return httpx.Response(201, json=metadata)


def client(root, core, brand="ANF", employee="employee-a"):
    transport = httpx.MockTransport(core)
    brand_id = "store-" + brand.lower()
    http = httpx.Client(base_url="https://core.example.test/api/core/v1/", transport=transport)
    workspace = DailyWorkspaces(TaskWorkspaceClient(http, "P1", APP_ID, brand_id,
                                                    lambda: AUTHORITY[brand_id]))
    boundary = CoreBoundary("https://core.example.test", ORIGIN, brand_id, APP_ID, root,
                            transport=transport, workspace=workspace)
    return TestClient(_create_app(boundary, brand, REFUND_STORE_CODES[brand], close_http=http.close),
                      cookies={SESSION_COOKIE: employee, CSRF_COOKIE: "synthetic"},
                      headers={"Origin": ORIGIN, "X-CSRF-Token": "synthetic"})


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
        "退款数量": 1, "店铺编码": REFUND_STORE_CODES[brand],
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


def submit(http, manifest, files):
    return http.post("/api/daily-reports", data={"manifest": json.dumps(manifest, ensure_ascii=False)},
                     files=files, headers={"Idempotency-Key": "test-daily"})


@pytest.mark.parametrize("lost", ["ANF-prior-orders.xlsx", "daily-report.txt"])
def test_report_survives_core_response_loss_and_restart(tmp_path, lost):
    core = CoreFixture()
    core.fail_after = lost
    manifest, files = sample("ANF")
    with client(tmp_path / "old", core) as first:
        assert submit(first, manifest, files).status_code == 503
        task_id = first.get("/api/daily-reports").json()["items"][0]["task_id"]
    task_path = f"/api/daily-reports/{task_id}"
    with client(tmp_path / "new", core) as restarted:
        resumed = restarted.post(task_path + "/resume")
        assert resumed.status_code == 200, resumed.text
        report = resumed.json()
        assert report["state"] == "COMPLETED" and report["archive_status"] == "ARCHIVED"
        assert report["timing"]["executionMs"] >= 0 and report["timing"]["deliveryMs"] >= 0
        assert restarted.get(task_path).json()["timing"] == report["timing"]
        summary = core.tasks[("store-anf", task_id)]["summary"]
        assert (summary["task_id"], summary["application_id"], summary["brand_id"]) == (task_id, APP_ID, "store-anf")
        assert summary["timing"] == report["timing"] and summary["executionFinishedAt"] and summary["deliveryFinishedAt"]
        assert report["comparison_date"] == "2025-10-29"
        assert Decimal(report["results"]["current"]["sales"]) == Decimal("50.10")
        assert Decimal(report["results"]["current"]["gross_metrics"]["sales"]) == Decimal("95.20")
        assert report["results"]["prior"]["cancellation_data_available"] is False
        assert "【ANF取消后补充】" in report["report_text"]
        assert submit(restarted, manifest, files).json()["task_id"] == task_id
        changed = deepcopy(manifest)
        changed["include_rprl"] = True
        assert submit(restarted, changed, files).status_code == 409
        grant = restarted.post(task_path + "/result/access-authorizations").json()["authorization_id"]
        download = restarted.get(task_path + "/result", params={"authorization_id": grant})
        assert download.content == report["report_text"].encode("utf-8")
        assert len(core.commits) == 6 and len(set(core.commits)) == 6
    with client(tmp_path / "hco", core, "HCO") as hco:
        assert hco.get(task_path).status_code == 404
        manifest_hco, files_hco = sample("HCO")
        hco_report = submit(hco, manifest_hco, files_hco).json()
        assert hco_report["state"] == "COMPLETED" and hco_report["task_id"] != task_id
        assert "【HCO取消后补充】" in hco_report["report_text"]
    with client(tmp_path / "other", core, employee="another-employee") as other:
        assert other.get(task_path).status_code == 404
        assert other.post(task_path + "/resume").status_code == 404
        assert other.post(task_path + "/result/access-authorizations").status_code == 404
        assert other.get("/api/daily-reports").json() == {"items": []}
    assert not list(tmp_path.rglob("*.sqlite*"))


def test_wrong_brand_refund_blocked_and_viewer_cannot_start(tmp_path):
    core = CoreFixture()
    manifest, files = sample("ANF", refund_brand="HCO")
    with client(tmp_path / "viewer", core, employee="viewer") as viewer:
        assert submit(viewer, manifest, files).status_code == 403
    with client(tmp_path / "worker", core) as worker:
        assert worker.post("/api/daily-reports", headers={"Origin": "https://wrong.example.test"}).status_code == 403
        result = submit(worker, manifest, files).json()
        assert result["state"] == "FAILED" and result["report_text"] is None
        assert result["archive_status"] == "NOT_APPLICABLE"
        assert "店铺编码" in result["error"]
        assert "daily-report.txt" not in core.commits


def test_reuse_traffic_workbook_across_periods_without_duplicate_upload(tmp_path):
    core = CoreFixture()
    manifest, files = sample("HCO")
    manifest["prior"]["traffic"][0]["slot"] = "traffic"
    files.pop("prior-traffic")
    files["traffic"] = ("HCO-traffic.xlsx", xlsx("流量", TRAFFIC_HEADERS, [
        ["2026-10-28", 100, 5, 10, 10, 3], ["2025-10-29", 50, 5, 10, 10, 3],
    ]))
    with client(tmp_path, core, "HCO") as worker:
        unconfirmed = {**manifest, "files_complete": 1}
        assert submit(worker, unconfirmed, files).status_code == 422
        assert not core.tasks
        report = submit(worker, manifest, files).json()
        assert report["state"] == "COMPLETED"
        assert core.commits.count("HCO-traffic.xlsx") == 1

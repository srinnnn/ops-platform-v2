from base64 import urlsafe_b64encode
from hashlib import sha256
from io import BytesIO
import json
from zipfile import ZipFile, ZIP_DEFLATED

from fastapi import HTTPException
from fastapi.testclient import TestClient
import httpx
from openpyxl import Workbook, load_workbook
import pytest

from p4.biore.daily.archive import DailyArchive
from p4.biore.daily.service import BioreDailyModule, PREFIX, SCOPE
from p4.biore.sit_runtime import create_sit_app
from p4.biore.tests.test_biore_review import Workspace, Archive, CONFIG, SCOPE as REVIEW_SCOPE
from p4.core_files import FileArchiveError
from p4.runtime_base import ReviewServiceConfig, create_review_service_app
from p4.workspace_store import CoreWorkspaceStore
from platform_task_workspace import TaskWorkspaceClient


DAY = "2026-12-26"
RUNS = PREFIX + "/runs"


def xlsx(*rows, title="数据"):
    book = Workbook()
    book.active.title = title
    for row in rows:
        book.active.append(row)
    for cells in book.active.rows:
        for cell in cells:
            if cell.data_type == "f":
                cell.data_type = "s"
    buf = BytesIO()
    book.save(buf)
    return buf.getvalue()


def store(amount="0.10"):
    return xlsx(["日期", "订单金额", "访客数", "支付买家数", "会员成交人数", "会员成交金额"],
                [DAY, amount, 12, 4, 2, "0.10"], [DAY, "0.20", 8, 0, 0, 0])


class Auth:
    def authenticate(self, request, *, brand_id, application_id, actions, module_id):
        assert module_id == "P1" and (brand_id, application_id) == SCOPE
        if request.headers.get("deny") in actions:
            raise HTTPException(403)
        return request.headers.get("employee", "operator")


@pytest.fixture
def api():
    workspace, files = Workspace(), Archive()
    cfg = ReviewServiceConfig(CONFIG.public_origin, CONFIG.core_origin, frozenset({SCOPE}))
    app = create_review_service_app(cfg, modules=[BioreDailyModule()], authorizer=Auth(),
                                    store=CoreWorkspaceStore({SCOPE: workspace}), files=files)
    with TestClient(app) as client:
        yield client, workspace, files


def post(client, *books, path=RUNS, key="key", deny=""):
    return client.post(path, headers={"Idempotency-Key": key, "deny": deny}, data={"report_date": DAY},
                       files=[("file", (f"{i}.xlsx", b)) for i, b in enumerate(books)])


def test_preview_validation_and_permissions(api):
    client, workspace, files = api
    preview = PREFIX + "/preview"
    assert post(client, store(), path=preview).json()["summary"]["order_amount"] == "0.30"
    assert post(client, store(), path=preview, deny="view").status_code == 403
    for action in ("execute", "file.upload"):
        assert post(client, store(), deny=action).status_code == 403
    for bad in (b"invalid", store("NaN"), xlsx(["日期", "访客数"], [DAY, 3]),
                xlsx(["日期", "访客数", "订单金额"], ["2026-12-25", 1, 2])):
        assert post(client, bad, path=preview).status_code == 422
        assert post(client, bad).status_code == 422
    bomb = BytesIO()
    with ZipFile(bomb, "w", ZIP_DEFLATED) as package:
        for i in range(2001):
            package.writestr(str(i), b"x")
    assert post(client, bomb.getvalue(), path=preview).status_code == 413
    assert post(client, b"x" * (20 * 1024**2 + 1), path=preview).status_code == 413
    assert not files.files and not workspace.rows


def test_daily_outputs_replay_and_retention(api):
    client, workspace, files = api
    books = [
        store(), xlsx(["统计日期", "商品ID", "商品名称", "支付件数", "支付金额", "成功退款金额"],
                      [DAY, "00123", "=1+1", 3, "0.32", 0]),
        xlsx(["订单付款时间", "订单编号", "买家实付金额", "宝贝总数量", "购物金信息"],
             [DAY, "01", "10", 2, "购物金充值本金：9.60"]),
        xlsx(["订单付款时间", "子订单编号", "主订单编号", "商家编码", "商品ID", "购买数量", "买家应付货款"],
             [DAY, "002", "01", "A", "00123", 3, "0.30"]),
        xlsx(*([[]] * 6), [None, None, "A", "A", None, None, None, "小蓝盖", 2, 2, "0001"],
             [None, None, None, "A", None, None, None, "小蓝盖", 1, 2, "0002"], title="数据源-单品计算"),
    ]
    response = post(client, *books)
    assert response.status_code == 200, response.text
    row = response.json()
    assert row["summary"] == dict(order_amount="0.30", visitors=20, file_count=5, exception_count=1)
    assert row["state"] == "COMPLETED" and len(files.files) == 8
    assert post(client, *books).json() == row and len(files.files) == 8
    assert post(client, store("20")).json()["detail"] == "IDEMPOTENCY_CONFLICT"
    task = row["task_id"]
    assert json.loads(files.files[task + "-exceptions"])[0]["code"] == "I1_I2_PAYMENT_AMOUNT_MISMATCH"
    assert json.loads(files.files[task + "-record"])["summary"] == row["summary"]
    url = RUNS + "/" + task
    for path in (url, url + "/result"):
        assert client.get(path, headers={"employee": "other"}).status_code == 404
    assert client.get(RUNS, headers={"employee": "other"}).json()["items"] == []
    assert client.get(url + "/result", headers={"deny": "file.download"}).status_code == 403
    downloaded = client.get(url + "/result")
    assert downloaded.content == files.files[task + "-report"]
    book = load_workbook(BytesIO(downloaded.content))
    headers, data = book["日報"].values
    values = dict(zip(headers, data))
    assert values["会员买家占比"] == 0.5 and values["购物金充值本金"] == 9.6
    assert list(book["防晒"].values)[-1][:3] == ("合计", 9, 0.3)
    assert book["销售明细"]["B2"].value == "00123"
    assert book["销售明细"]["C2"].data_type == "s"
    workspace.rows[task]["payload"] = {"retention_state": "DETAIL_PRUNED"}
    pruned = client.get(url).json()
    assert pruned["summary"] == row["summary"] and "files" not in pruned
    assert post(client, *books).json() == pruned
    expired = client.get(url + "/result")
    assert expired.status_code == 410 and expired.json()["detail"] == "FILE_RETENTION_EXPIRED"


def test_uncertain_archive_resumes_identical_operations(api, monkeypatch):
    client, workspace, files = api
    data = store()
    upload = files.upload_archived

    def interrupt(task, item, content):
        files.interrupt = item["kind"] == "report"
        return upload(task, item, content)

    monkeypatch.setattr(files, "upload_archived", interrupt)
    assert post(client, data).status_code == 503
    pending, = client.get(RUNS + "?idempotency_key=key").json()["items"]
    assert pending["state"] == "PROCESSING"
    done = post(client, data).json()
    assert done["state"] == "COMPLETED" and done["task_id"] == pending["task_id"]
    assert len(workspace.rows) == 1 and len(files.files) == 4


def test_store_day_zero_denominator_reconciliation_and_changed_input(api):
    client, workspace, files = api
    daily = xlsx(["统计日期", "访客数", "支付金额", "会员成交人数", "支付买家数", "支付转化率", "支付件数"],
                 ["2026-12-25", 8, 200, 2, 2, "25%", 3], [DAY, 5, "1,000.40", 0, 0, "0%", 2], title="data")
    products = xlsx(["统计日期", "商品ID", "商品名称", "支付件数", "支付金额", "成功退款金额"],
                    [DAY, "001", "凝蜜", 1, "1000.39", 0])
    preview = post(client, daily, products, path=PREFIX + "/preview").json()
    summary = preview["summary"]
    assert summary == dict(order_amount="1000.40", visitors=5, file_count=2, exception_count=1)
    assert preview["exceptions"][0]["code"] == "I1_I2_PAYMENT_ITEMS_MISMATCH"
    row = post(client, daily, products).json()
    assert row["summary"] == summary
    headers, values = load_workbook(BytesIO(files.files[row["task_id"] + "-report"]))["日報"].values
    assert dict(zip(headers, values))["会员买家占比"] is None
    changed = post(client, b"changed")
    assert changed.status_code == 409 and changed.json()["detail"] == "IDEMPOTENCY_CONFLICT"
    assert post(client, daily, daily, key="different").status_code == 422
    assert len(workspace.rows) == 1


def test_sit_opt_in_and_workspace_receipt():
    env = {
        "ENV_ORIGIN": "sit",
        "OPS_BIORE_REVIEW_CONFIG_JSON": json.dumps({
            "public_origin": CONFIG.public_origin, "core_origin": CONFIG.core_origin,
            "brand_id": SCOPE[0], "application_id": REVIEW_SCOPE[1],
            "workspace_secret_env": "OPS_P4_BIORE_WORKSPACE_SECRET",
        }),
        "OPS_P4_BIORE_WORKSPACE_SECRET": urlsafe_b64encode(bytes(32)).decode().rstrip("="),
        "OPS_P1_BIORE_WORKSPACE_SECRET": urlsafe_b64encode(bytes([1])*32).decode().rstrip("="),
        "OPS_BUSINESS_CORE_WORKLOAD_SECRET": urlsafe_b64encode(bytes(range(32))).decode().rstrip("="),
    }
    with TestClient(create_sit_app(env)) as client:
        assert client.get("/api/health").json()["modules"] == ["biore-review", "biore-daily"]
        assert client.get(RUNS).status_code == 401
    task = dict(task_id="one", brand_id=SCOPE[0], application_id=SCOPE[1])
    item = dict(name="r.xlsx", kind="report", size=1, sha256=sha256(b"x").hexdigest(), operation_id="one-report")

    def handle(request):
        assert request.url.path.endswith(f"/P1/{SCOPE[1]}/{SCOPE[0]}/tasks/one/files/one-report")
        if request.method == "GET":
            return httpx.Response(404, json={"error": {"code": "ARCHIVE_RECEIPT_NOT_FOUND"}})
        assert request.headers["X-File-Role"] == "result" and request.content == b"x"
        return httpx.Response(201, json={**item, "original_name": "r.xlsx", "file_id": "ok",
                                         "file_role": "result", "scope": {**task, "module_id": "P1"}})

    with httpx.Client(base_url=CONFIG.core_origin, transport=httpx.MockTransport(handle)) as http:
        archive = DailyArchive(TaskWorkspaceClient(http, "P1", SCOPE[1], SCOPE[0], lambda: "demo"))
        assert archive.recover_receipt(task, item) is None
        assert archive.upload_archived(task, item, b"x") == "ok"
        with pytest.raises(FileArchiveError):
            archive.upload_archived(task, item, b"y")

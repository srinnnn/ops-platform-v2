"""Exercise the module through the shared HTTP and Core workspace boundaries."""

from base64 import urlsafe_b64encode
from copy import deepcopy
from io import BytesIO
import json
from zipfile import ZIP_DEFLATED, ZipFile

from fastapi.testclient import TestClient
from openpyxl import Workbook, load_workbook
import pytest

from p4.columbia.domain import APPLICATION_ID, COLUMBIA_BRAND_ID, SCOPE, SHOP_ID, STANDARD_LIMIT
from p4.columbia.service import ColumbiaReviewModule
from p4.columbia.sit_runtime import create_sit_app, load_sit_config
from p4.columbia.workbooks import workbook
from p4.core_files import FileArchiveError
from p4.runtime_base import ReviewServiceConfig, create_review_service_app
from p4.workspace_store import CoreWorkspaceStore
from platform_task_workspace import WorkspaceError


ROOT = "/api/p4/v1/columbia/reviews"
TASKS = ROOT + "/tasks"
CONFIG = ReviewServiceConfig("https://portal.example.test", "https://core.example.test", frozenset({SCOPE}))
PLATFORM = ["商品ID", "商品编码", "商品名称", "SKUID", "规格值", "活动价"]
ROW = ["11", "1234567", "外套 AE8888", "22", "001 黑,M", "100.01"]
MASTER = [["在售商品id", "商品名称", "商品编码", "SKUID", "规格编码", "规格组合"],
          ["11", "外套 AE8888", "1234567", "22", "1234567001-M", "001 黑.M"]]


def xlsx(name, rows, *, hidden=None, second=None):
    wb = Workbook()
    ws = wb.active
    ws.title = name
    for row in rows:
        ws.append(row)
    if hidden:
        ws.row_dimensions[hidden].hidden = True
    if second:
        other = wb.create_sheet(second)
        for row in rows:
            other.append(row)
    buf = BytesIO()
    wb.save(buf)
    wb.close()
    return buf.getvalue()


class Workspace:
    def __init__(self):
        self.tasks = {}

    def create(self, task_id, owner, key, fingerprint, payload, summary):
        for doc in self.tasks.values():
            if (doc["employee_id"], doc["idempotency_key"]) == (owner, key):
                if doc["request_sha256"] != fingerprint:
                    raise WorkspaceError(409, "IDEMPOTENCY_CONFLICT")
                return deepcopy(doc)
        self.tasks[task_id] = {
            "task_id": task_id, "employee_id": owner, "idempotency_key": key, "request_sha256": fingerprint,
            "payload": deepcopy(payload), "summary": deepcopy(summary), "revision": 1,
        }
        return self.get(task_id)

    def get(self, task_id):
        return deepcopy(self.tasks[task_id])

    def list(self, owner, *, cursor, idempotency_key):
        return {"items": [doc for doc in self.tasks.values() if doc["employee_id"] == owner
                          and (idempotency_key is None or doc["idempotency_key"] == idempotency_key)]}

    def replace(self, task_id, revision, payload, summary):
        doc = self.tasks[task_id]
        assert doc["revision"] == revision
        doc.update(revision=revision + 1, payload=deepcopy(payload), summary=deepcopy(summary))
        return self.get(task_id)


class Gateway:
    def __init__(self):
        self.blobs = {}
        self.lost = None
        self.actions = []

    def authenticate(self, request, *, brand_id, application_id, actions):
        assert (brand_id, application_id) == SCOPE
        self.actions.append(actions)
        return request.headers.get("actor", "one")

    def upload_archived(self, task, item, content):
        key = item["operation_id"]
        assert key not in self.blobs
        self.blobs[key] = content
        if item["role"] == self.lost:
            raise FileArchiveError("UNKNOWN")
        return key

    def recover_receipt(self, task, item):
        key = item["operation_id"]
        return key if key in self.blobs else None

    def download_original(self, task, *, operation_id, expected_size, expected_sha256):
        return self.blobs[operation_id]


@pytest.fixture
def api():
    workspace, gateway = Workspace(), Gateway()
    app = create_review_service_app(
        CONFIG, modules=[ColumbiaReviewModule()], authorizer=gateway,
        store=CoreWorkspaceStore({SCOPE: workspace}), files=gateway,
    )
    with TestClient(app) as client:
        client.workspace = workspace
        client.gateway = gateway
        yield client


def submit(api, op, books, *, preview=False, key="test", **params):
    if not preview:
        params.setdefault("confirmed", True)
    return api.post(
        ROOT + "/preview" if preview else TASKS, headers={"Idempotency-Key": key},
        data={"operation": op, "parameters": json.dumps(params)},
        files={k: (k + ".xlsx", v) for k, v in books.items()},
    )


def ok(response):
    assert response.status_code == 200, response.text
    return response.json()


def legacy():
    return {"brand": xlsx("1017-1018社群选品", [["SAP#", "SAP Style", "活动价"], ["1234567001", "1234567", 100]]),
            "platform": xlsx("Sheet0", [PLATFORM, ROW])}


@pytest.mark.parametrize("lost", ["frozen_plan_source", "audit_package"])
def test_receipt_recovery_and_pruned_summary(api, lost):
    books = legacy()
    api.gateway.lost = lost
    assert submit(api, "legacy", books).status_code == 503
    assert api.gateway.actions[-1] == ("execute", "file.upload")
    doc, = ok(api.get(TASKS + "?idempotency_key=test"))["items"]
    tid = doc["task_id"]
    url = TASKS + "/" + tid
    assert doc["state"] != "COMPLETED"
    api.gateway.lost = None
    task = ok(submit(api, "legacy", books))
    assert task["task_id"] == tid and task["state"] == "COMPLETED"
    assert task["result"]["records"][0]["difference"] == "0.01"
    assert ok(submit(api, "legacy", books)) == task
    assert len(api.gateway.blobs) == 3
    assert api.get(url + "/original?role=platform").content == books["platform"]
    with ZipFile(BytesIO(api.get(url + "/report").content)) as package:
        assert json.loads(package.read("result.json")) == task["result"]
        wb = load_workbook(BytesIO(package.read("异常明细.xlsx")))
        assert wb["异常记录"].max_row == 2
        wb.close()
    for suffix in ("", "/original", "/report"):
        assert api.get(url + suffix, headers={"actor": "two"}).status_code == 403
    assert not ok(api.get(TASKS, headers={"actor": "two"}))["items"]
    api.workspace.tasks[tid]["payload"] = {"retention_state": "DETAIL_PRUNED"}
    detail = ok(api.get(url))
    assert detail["summary"] == task["summary"] and "result" not in detail and "originals" not in detail
    for suffix in ("/report", "/original"):
        expired = api.get(url + suffix)
        assert expired.status_code == 410 and expired.json()["detail"] == "FILE_RETENTION_EXPIRED"


def test_no_receipt_keeps_original(api):
    books = legacy()
    api.gateway.lost = "frozen_plan_source"
    assert submit(api, "legacy", books).status_code == 503
    api.gateway.blobs.clear()
    assert submit(api, "legacy", books).status_code == 503
    assert not api.gateway.blobs and len(api.workspace.tasks) == 1
    assert submit(api, "legacy", books, sheet="changed").status_code == 409


@pytest.mark.parametrize("custom", [False, True])
def test_fixed_price(api, custom):
    op = "fixed-price-custom" if custom else "fixed-price"
    books = {
        "brand": xlsx("商品清单", [["SKU", "JDE Style", "JDE SKU", "申请" if custom else "D11申请价"],
                                ["1234567001", "AE8888", "AE8888001", 100.01]]),
        "platform": xlsx("Sheet0", [PLATFORM[:-1] + ["售价" if custom else "一口价", "错误信息"], ROW]),
    }
    params = {}
    if custom:
        preview = ok(submit(api, op, books, preview=True, brand_column="D", platform_column="F"))
        params["selection"] = preview["selection"]
        assert not api.gateway.blobs
    assert ok(submit(api, op, books, **params))["summary"]["counts"] == {"一致": 1}


def test_direct_prefers_second_price(api):
    books = {
        "brand": xlsx("第一", [["SAP", "SKU", "价格"], ["1234567001", "AE8888001", 55]]),
        "second": xlsx("第二", [["Material SKU", "SKU", "单件折扣"], ["1234567001", "AE8888001", 100.01]]),
        "platform": xlsx("Sheet0", [PLATFORM + ["错误信息"], ROW]),
        "master": xlsx("Sheet0", MASTER),
    }
    opts = dict(source1_sheet="第一", source1_price_column="C", source2_sheet="第二", second_price_header="单件折扣")
    opts["selection"] = ok(submit(api, "direct", books, preview=True, **opts))["selection"]
    task = ok(submit(api, "direct", books, **opts))
    record, = task["result"]["records"]
    assert record["status"] == "一致" and record["price_source"] == "原表2"


def test_direct_preset_uses_first_only_for_absent_material(api):
    padding = [None] * 23
    books = {
        "brand": xlsx("D11 Pricelist", [[], [], ["SAP", "SKU", *padding, "D11\n普惠价 price"],
                                        ["1234567001", "AE8888001", *padding, "100.01"]]),
        "second": xlsx("单件折扣", [[], [], ["Material SKU", "SKU", "单价"], ["1234567002", "AE8888002", 55]]),
        "platform": xlsx("Sheet0", [PLATFORM + ["错误信息"], ROW]),
        "master": xlsx("Sheet0", MASTER),
    }
    record, = ok(submit(api, "direct", books))["result"]["records"]
    assert record["status"] == "一致" and record["price_source"] == "原表1"


def test_membership_visibility_and_selection(api):
    books = {
        "brand": xlsx("商品", [["Material SKU", "SKU", "Description"],
                             ["1234567001", "AE8888001", "外套"], ["2345678001", "AE7777001", "裤子"]], hidden=3),
        "master": xlsx("Sheet0", MASTER),
        "platform": xlsx("Sheet0", [["商品ID", "商品编码", "商品名称", "错误信息"], ["11", "", "外套 AE8888"]]),
    }
    selection = ok(submit(api, "membership", books, preview=True, sheet="商品"))["selection"]
    assert selection["hidden_rows_excluded"] == 1
    assert submit(api, "membership", books, selection={**selection, "visible_rows": 2}).status_code == 422
    assert not api.gateway.blobs
    assert ok(submit(api, "membership", books, selection=selection))["summary"]["quantity_check"] == "一致"


def test_web_schedule_and_capture_replay(api):
    rows = [[], ["日期", "发布时间", "分类", "投放社群", "参考文案"], ["12/26", "12:00", "活动", "东区", "上新！"]]
    books = {"brand": xlsx("排期-正价", rows, second="排期-奥莱")}
    for year in (True, 1999, 2101, "2026", None):
        assert submit(api, "web", books, preview=True, year=year).status_code == 422
    assert len(ok(submit(api, "web", books, year=2026, preview=True))["source_rows"]) == 2
    assert api.gateway.actions[-1] == ("view",) and not api.gateway.blobs
    task = ok(submit(api, "web", books, year=2026))
    assert task["state"] == "PREPARED"
    url = TASKS + "/" + task["task_id"]
    ok(api.post(url + "/collection-state", json={"phase": "COLLECTING"}))
    records = [{"id": "1", "name": "1226正价-东区", "status": "生效中", "start": "2026-12-26",
                "end": "2026-12-27", "speech": "上 新！"}]
    for complete, data in ((1, records), (True, []), (False, records)):
        assert api.post(url + "/capture", json={"collection_complete": complete, "records": data}).status_code == 422
    capture = {"collection_complete": True, "records": records}
    records[0]["url"] = "https://master.weimob.com.example.test/task"
    assert api.post(url + "/capture", json=capture).status_code == 422
    records[0]["url"] = "https://master.weimob.com/task?query=value"
    assert api.post(url + "/capture", headers={"actor": "two"}, json=capture).status_code == 403
    result = ok(api.post(url + "/capture", json=capture))
    row, = result["result"]["records"]
    assert row["speech_equal"] and not row["date_equal"] and row["status"] == "不一致"
    assert row["url"] == "https://master.weimob.com/task"
    assert ok(api.post(url + "/capture", json=capture)) == result
    records[0]["end"] = "2026-12-26"
    assert api.post(url + "/capture", json=capture).status_code == 409
    assert api.post(url + "/collection-state", json={"phase": "CANCELLED"}).status_code == 409
    assert len(api.gateway.blobs) == 2


def test_coupon_style_and_rule(api):
    books = {"brand": xlsx("选品", [["JDE Style"], ["AE8888"], ["AE8888"]])}
    selection = ok(submit(api, "coupon", books, preview=True, sheet="选品", column="A"))["selection"]
    task = ok(submit(api, "coupon", books, selection=selection))
    records = [{"id": cid, "name": f"满{n}减{n//10}", "mode": "指定商品", "complete": True,
                "usage_rules_text": f"满{n}减{n//10}元券，单笔订单实付满{n}元及以上可使用。",
                "products": [{"id": "3", "name": "上衣 AE8888", "page": 1}], "total": 1, "pages": 1}
               for cid, n in [("68114886", 2000), ("68116882", 1000)]]
    url = TASKS + "/" + task["task_id"] + "/capture"
    assert api.post(url, json={"collection_complete": True, "records": records[:1]}).status_code == 422
    records[0]["products"][0]["name"] = "上衣 AE88881"
    records[1]["usage_rules_text"] = records[0]["usage_rules_text"]
    done = ok(api.post(url, json={"collection_complete": True, "records": records}))
    assert done["summary"]["counts"] == {"缺失": 1, "匹配": 1}
    assert done["summary"]["rule_counts"] == {"不一致": 1, "一致": 1}
    pending = ok(submit(api, "coupon", books, key="later"))
    endpoint = TASKS + "/" + pending["task_id"] + "/capture"
    capture = {"collection_complete": True, "records": records}
    assert api.post(endpoint, json=capture).status_code == 422
    capture.update(confirmed=True, selection=selection)
    assert ok(api.post(endpoint, json=capture))["summary"] == done["summary"]


@pytest.mark.parametrize("phase", ["CANCELLED", "FAILED"])
def test_terminal_collection_state(api, phase):
    task = ok(submit(api, "coupon", {"brand": xlsx("选品", [["JDE Style"], ["AE8888"]])}))
    url = TASKS + "/" + task["task_id"] + "/collection-state"
    assert ok(api.post(url, json={"phase": phase}))["state"] == phase
    assert api.post(url, json={"phase": "COLLECTING"}).status_code == 409


def test_guards_before_writes(api):
    books = legacy()
    for op, files in [("unknown", books), ("direct", books), ("web", books), ("legacy", {"brand": b"broken"})]:
        assert submit(api, op, files).status_code == 422
    assert submit(api, "legacy", books, confirmed=1).status_code == 422
    assert submit(api, "legacy", books, key="").status_code == 422
    assert not api.workspace.tasks and not api.gateway.blobs
    with pytest.raises(ValueError):
        workbook("large.xlsx", b"a" * (STANDARD_LIMIT + 1))
    data = BytesIO(books["brand"])
    with ZipFile(data, "a") as archive:
        for i in range(2001):
            archive.writestr(str(i), b"")
    with pytest.raises(ValueError):
        workbook("members.xlsx", data.getvalue())
    data = BytesIO(books["brand"])
    with ZipFile(data, "a", compression=ZIP_DEFLATED) as archive:
        with archive.open("padding", "w") as padding:
            for _ in range(64):
                padding.write(bytes(1024**2))
    with pytest.raises(ValueError):
        workbook("expanded.xlsx", data.getvalue())


def test_sit_profile():
    cfg = {"brand_id": COLUMBIA_BRAND_ID, "application_id": APPLICATION_ID, "shop_id": SHOP_ID,
           "workspace_secret_env": "OPS_P4_COLUMBIA_WORKSPACE_SECRET",
           "public_origin": CONFIG.public_origin, "core_origin": CONFIG.core_origin}
    env = {"ENV_ORIGIN": "sit", "OPS_COLUMBIA_REVIEW_CONFIG_JSON": json.dumps(cfg),
           cfg["workspace_secret_env"]: urlsafe_b64encode(bytes(32)).decode().rstrip("="),
           "OPS_BUSINESS_CORE_WORKLOAD_SECRET": urlsafe_b64encode(bytes(range(32))).decode().rstrip("=")}
    with pytest.raises(ValueError):
        load_sit_config({**env, "ENV_ORIGIN": "prod"})
    with pytest.raises(ValueError):
        load_sit_config({**env, "OPS_COLUMBIA_REVIEW_CONFIG_JSON": json.dumps({**cfg, "shop_id": "wrong"})})
    with TestClient(create_sit_app(env)) as client:
        assert ok(client.get("/api/health"))["modules"] == ["columbia"]

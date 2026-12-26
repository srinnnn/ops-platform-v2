from base64 import urlsafe_b64encode
from copy import deepcopy
from datetime import datetime, timezone
from hashlib import sha256
from io import BytesIO
import json
from zipfile import ZipFile

from fastapi import HTTPException
from fastapi.testclient import TestClient
import httpx
from openpyxl import Workbook
import pytest

from p4.biore.domain import Capture, Mapping, OMS_CODE, OMS_SHOP, SCOPE, SELLER_SHOP, STANDARD_LIMIT
from p4.biore.engine import evaluate
from p4.biore.service import BioreReviewModule, PREFIX
from p4.biore.sit_runtime import create_sit_app, load_sit_config
from p4.biore.workbooks import freeze_plan, inspect_workbook
from p4.core_files import FileArchiveError
from p4.runtime_base import ReviewServiceConfig, create_review_service_app
from p4.workspace_store import CoreWorkspaceStore
from platform_task_workspace import WorkspaceError


CONFIG = ReviewServiceConfig("https://portal.example.test", "https://core.example.test", frozenset({SCOPE}))
MAPPING = dict(sheet="机制", header_row=1, start_row=2, end_row=2, item_id_column=1, sku_column=2,
               price_column=3, final_price_column=4, coupon_column=5, fixed_gift_column=6,
               order_gift_sheet="本期加赠")
PRODUCT = ["123456", "201", "99.90", "89.99", "10", "防晒小样15g*1"]


def workbook(*products):
    book = Workbook()
    sheet = book.active
    sheet.title = "机制"
    sheet.append(["商品 ID", "SKU", "活动价", "到手价", "商品券", "固定赠品"])
    for row in products or [PRODUCT]:
        sheet.append(row)
    book.create_sheet("本期加赠").append(["满 200 元赠礼袋，预售会员专享"])
    out = BytesIO()
    book.save(out)
    return out.getvalue()


def packet():
    return {
        "captured_at": datetime.now(timezone.utc).isoformat(),
        "qianniu": {"shop_name": SELLER_SHOP, "complete": True, "items": [{
            "item_id": "123456", "sku_id": "201", "common_coupon_price": "99.99",
            "coupons": [{"coupon_id": "one", "amount": 10, "threshold": 90, "remaining": 100, "ended": False}],
            "gifts": [{"name": "防晒小样15g", "quantity": 1}],
        }]},
        "oms": {"shop_name": OMS_SHOP, "shop_code": OMS_CODE, "complete": True, "items": [{
            "item_id": "123456", "sku_id": "201", "rules": [
                {"activity_code": "A", "active": True, "threshold": "200", "presale": True,
                 "audience": "member", "gifts": [{"name": "礼袋"}]},
            ],
        }]},
    }


class Workspace:
    def __init__(self):
        self.rows = {}

    def create(self, task_id, employee_id, idempotency_key, request_sha256, payload, summary):
        for row in self.rows.values():
            if (row["employee_id"], row["idempotency_key"]) == (employee_id, idempotency_key):
                if row["request_sha256"] != request_sha256:
                    raise WorkspaceError(409, "IDEMPOTENCY_CONFLICT")
                return row
        self.rows[task_id] = dict(task_id=task_id, employee_id=employee_id, idempotency_key=idempotency_key,
                                  request_sha256=request_sha256, payload=payload, summary=summary, revision=1)
        return self.rows[task_id]

    def get(self, task_id):
        if task_id not in self.rows:
            raise WorkspaceError(404, "TASK_NOT_FOUND")
        return self.rows[task_id]

    def replace(self, task_id, revision, payload, summary):
        row = self.rows[task_id]
        assert row["revision"] == revision
        row.update(revision=revision + 1, payload=payload, summary=summary)
        return row

    def list(self, employee, cursor, idempotency_key):
        return {"items": [r for r in self.rows.values() if r["employee_id"] == employee
                          and idempotency_key in (None, r["idempotency_key"])]}


class Archive:
    def __init__(self):
        self.files = {}
        self.interrupt = False

    def recover_receipt(self, task, item):
        key = item["operation_id"]
        if key in self.files:
            assert sha256(self.files[key]).hexdigest() == item["sha256"]
            return key

    def upload_archived(self, task, item, content):
        key = item["operation_id"]
        assert key not in self.files
        self.files[key] = content
        if self.interrupt:
            self.interrupt = False
            raise FileArchiveError("FILE_RECEIPT_UNCOMMITTED")
        return key

    def download_original(self, task, *, operation_id, expected_size, expected_sha256):
        return self.files[operation_id]


class Auth:
    def authenticate(self, request, *, brand_id, application_id, actions):
        assert (brand_id, application_id) == SCOPE
        if request.headers.get("deny") in actions:
            raise HTTPException(403, "PERMISSION_DENIED")
        return request.headers.get("employee", "operator")


@pytest.fixture
def api():
    workspace, files = Workspace(), Archive()
    app = create_review_service_app(CONFIG, modules=[BioreReviewModule()], authorizer=Auth(),
                                    store=CoreWorkspaceStore({SCOPE: workspace}), files=files)
    with TestClient(app) as client:
        yield client, workspace, files


def prepare(client, data, mapping=MAPPING):
    return client.post(PREFIX + "/preparations", data={"mapping": json.dumps(mapping)},
                       headers={"Idempotency-Key": "same"}, files={"file": ("机制.xlsx", data)})


def start(client):
    response = prepare(client, workbook())
    assert response.status_code == 200, response.text
    path = PREFIX + "/tasks/" + response.json()["task_id"]
    assert client.post(path + "/collection-state", json={"phase": "COLLECTING"}).status_code == 200
    return path


def test_inspect_and_resume_original(api):
    client, workspace, files = api
    data = workbook()
    upload = {"file": ("计划.xlsx", data)}
    assert client.post(PREFIX + "/inspection", files=upload, headers={"deny": "view"}).status_code == 403
    sheets = client.post(PREFIX + "/inspection", files=upload).json()["sheets"]
    assert [s["name"] for s in sheets] == ["机制", "本期加赠"]
    assert sheets[0]["suggested_mapping"]["item_id_column"] == 1
    assert sheets[0]["missing"] == [] and sheets[0]["sample_rows"][1] == PRODUCT
    assert not workspace.rows and not files.files
    files.interrupt = True
    assert prepare(client, data).status_code == 503
    lookup = client.get(PREFIX + "/preparations?idempotency_key=same").json()["task"]
    assert lookup["state"] == "PREPARED" and not lookup["original_ready"]
    assert prepare(client, data).json()["task_id"] == lookup["task_id"]
    assert prepare(client, data).json()["original_ready"]
    assert len(files.files) == len(workspace.rows) == 1
    assert prepare(client, data, {**MAPPING, "price_column": 4, "final_price_column": 3}).status_code == 409
    assert client.get(PREFIX + "/tasks/" + lookup["task_id"] + "/original").content == data


@pytest.mark.parametrize("column", ["sku_column", "coupon_column", "fixed_gift_column", "item_id_column"])
def test_missing_mapping_must_not_be_guessed(api, column):
    client, workspace, files = api
    mapping = {k: v for k, v in MAPPING.items() if k != column}
    assert prepare(client, workbook(), mapping).status_code == 422
    assert not workspace.rows and not files.files


def test_invalid_rows_and_package_bounds():
    for row in (PRODUCT, ["", "202", "10"], ["123", "202", "=1+2"], ["124", "202", None, None, 3, "=1"]):
        with pytest.raises(HTTPException):
            freeze_plan(workbook(PRODUCT, row), Mapping(**{**MAPPING, "end_row": 3}))
    with pytest.raises(HTTPException):
        freeze_plan(workbook(["123", "201"]), Mapping(**MAPPING))
    member_overflow = BytesIO()
    with ZipFile(member_overflow, "w") as package:
        for index in range(2001):
            package.writestr(str(index), b"")
    for data in (member_overflow.getvalue(), bytes(STANDARD_LIMIT + 1), workbook(*([["1"]] * 2001))):
        with pytest.raises(HTTPException) as error:
            inspect_workbook(data)
        assert error.value.status_code == 413


def test_collection_state_and_ownership(api):
    client, workspace, files = api
    path = start(client)
    for endpoint in ("", "/original", "/audit-bundle"):
        assert client.get(path + endpoint, headers={"employee": "other"}).status_code == 404
    assert client.get(PREFIX + "/tasks", headers={"employee": "other"}).json()["items"] == []
    state = path + "/collection-state"
    failure = {"phase": "FAILED", "reason": "WRONG_SHOP"}
    assert client.post(state, json=failure, headers={"employee": "other"}).status_code == 404
    assert client.post(state, json={"phase": "FAILED", "reason": "TIMEOUT"}).status_code == 422
    assert client.get(path).json()["state"] == "COLLECTING"
    assert client.post(state, json=failure).json()["failure_reason"] == "WRONG_SHOP"
    assert client.post(state, json={"phase": "COLLECTING"}).status_code == 409
    assert client.post(path + "/capture", json=packet()).status_code == 409


def test_cancel_only_before_collection(api):
    client, _, _ = api
    task = prepare(client, workbook()).json()
    path = PREFIX + "/tasks/" + task["task_id"] + "/collection-state"
    assert client.post(path, json={"phase": "CANCELLED"}).json()["state"] == "CANCELLED"
    assert client.post(path, json={"phase": "COLLECTING"}).status_code == 409


def test_core_size_rejection_preserves_preparation(api, monkeypatch):
    client, workspace, files = api

    def reject(*args):
        httpx.Response(413, request=httpx.Request("PUT", CONFIG.core_origin)).raise_for_status()

    monkeypatch.setattr(files, "upload_archived", reject)
    response = prepare(client, workbook())
    assert response.status_code == 413 and "保留原单" in response.text
    task = client.get(PREFIX + "/preparations?idempotency_key=same").json()["task"]
    assert task["state"] == "PREPARED" and not task["original_ready"] and len(workspace.rows) == 1


def test_capture_recovery_and_immutable_audit(api):
    client, workspace, files = api
    path = start(client)
    data = packet()
    url = path + "/capture"
    assert client.post(url, json=data, headers={"deny": "file.upload"}).status_code == 403
    for channel, change in [("qianniu", {"shop_name": "其他"}), ("oms", {"items": []}),
                            ("oms", {"shop_code": "unknown"}), ("qianniu", {"complete": False})]:
        invalid = deepcopy(data)
        invalid[channel].update(change)
        assert client.post(url, json=invalid).status_code == 422
    assert len(files.files) == 1
    files.interrupt = True
    assert client.post(url, json=data).status_code == 503
    assert client.post(path + "/collection-state", json={"phase": "FAILED", "reason": "WRONG_SHOP"}).status_code == 409
    changed = deepcopy(data)
    changed["qianniu"]["items"][0]["common_coupon_price"] = "49.00"
    assert client.post(url, json=changed).status_code == 409
    task = client.post(url, json=data).json()
    assert task["state"] == "COMPLETED"
    assert client.post(url, json=data).json() == task
    assert len(files.files) == 2
    assert client.post(path + "/collection-state", json={"phase": "CANCELLED"}).status_code == 409
    results = {r["category"]: r for r in task["results"]}
    assert results["calculation"]["status"] == "FAIL"
    assert results["calculation"]["actual"] == "89.90"
    assert results["price"]["expected"] == "89.99" and results["price"]["status"] == "PASS"
    assert results["coupon"]["status"] == "PASS"
    assert results["stock"]["color"] == "YELLOW"
    assert results["fixed_gift"]["status"] == "PASS"
    assert results["order_gift"]["status"] == "UNKNOWN"
    archive = client.get(path + "/audit-bundle").content
    with ZipFile(BytesIO(archive)) as bundle:
        assert bundle.read("audit-summary.csv").startswith(b"\xef\xbb\xbf")
        assert json.loads(bundle.read("capture.json")) == data
        assert json.loads(bundle.read("results.json")) == task["results"]
        context = json.loads(bundle.read("audit-context.json"))
        assert context["plan"]["order_rules"][0]["raw"] == "满 200 元赠礼袋，预售会员专享"
    ack = path + "/acknowledgements"
    assert client.post(ack, json={"confirm_all": False}).status_code == 422
    assert client.post(ack, json={"result_id": "other"}).status_code == 422
    first = client.post(ack, json={"result_id": results["stock"]["result_id"]}).json()
    assert first["acknowledged_count"] == 1
    done = client.post(ack, json={"confirm_all": True}).json()
    assert len(done["acknowledgements"]) == 2
    assert done["acknowledgements"][1]["employee_id"] == "operator"
    assert done["results"] == task["results"] and done["summary"] == task["summary"]
    assert client.get(path + "/audit-bundle").content == archive
    row = workspace.rows[task["task_id"]]
    assert row["payload"]["task"]["retention_lifecycle"] == "TERMINAL"
    row["payload"] = {"retention_state": "DETAIL_PRUNED", "retention_days": 180}
    pruned = client.get(path).json()
    assert pruned["summary"] == task["summary"] and "results" not in pruned
    for endpoint in ("/original", "/audit-bundle"):
        response = client.get(path + endpoint)
        assert response.status_code == 410 and response.json()["detail"] == "FILE_RETENTION_EXPIRED"


@pytest.mark.parametrize("remaining,ended,color", [
    (0, False, "RED"), (1, False, "YELLOW"), (101, False, "GREEN"), (0, True, "GRAY"), (None, False, "GRAY"),
])
def test_coupon_gift_and_price_boundaries(remaining, ended, color):
    data = packet()
    product = data["qianniu"]["items"][0]
    product["coupons"][0].update(amount="10.01", remaining=remaining, ended=ended)
    product["common_coupon_price"] = "100.00"
    product["gifts"][0]["quantity"] = 2
    plan = freeze_plan(workbook(), Mapping(**MAPPING))
    rows, _ = evaluate(plan, Capture.model_validate(data), datetime.now(timezone.utc))
    results = {r["category"]: r for r in rows}
    assert results["stock"]["color"] == color
    for category in ("coupon", "price", "fixed_gift"):
        assert results[category]["status"] == "FAIL"


def test_order_conditions_do_not_substitute_for_fixed_gifts():
    plan = freeze_plan(workbook(), Mapping(**MAPPING))
    data = packet()
    seller = data["qianniu"]["items"][0]
    oms = data["oms"]["items"][0]
    seller["gifts"] = []
    oms["rules"][0]["threshold"] = "300"
    direct = dict(active=True, activity_code="fixed", threshold=0, presale=False, audience="all",
                  memo="", sku_id="201", gifts=[{"name": "防晒小样15g", "quantity": 1}])
    oms["rules"].append(direct)
    rows, summary = evaluate(plan, Capture.model_validate(data), datetime.now(timezone.utc))
    assert summary["fixed_gift"] == {"PASS": 1}
    order = next(r for r in rows if r["category"] == "order_gift")
    assert order["status"] == "UNKNOWN" and "门槛" in order["reason"] and order["expected"] == "200"
    direct["presale"] = True
    _, summary = evaluate(plan, Capture.model_validate(data), datetime.now(timezone.utc))
    assert "PASS" not in summary["fixed_gift"]


def test_declared_absences_and_missing_evidence():
    mapping = Mapping(sheet="机制", header_row=1, start_row=2, end_row=2, item_id_column=1,
                      price_column=3, final_price_column=4, no_sku=True, no_coupon=True,
                      no_fixed_gift=True, no_order_gift=True)
    plan = freeze_plan(workbook(["123456", None, "9.99", "9.99"]), mapping)
    data = packet()
    data["qianniu"]["items"] = [{"item_id": "123456", "coupons": []}]
    data["oms"]["items"] = [{"item_id": "123456", "rules": []}]
    _, summary = evaluate(plan, Capture.model_validate(data), datetime.now(timezone.utc))
    assert summary["calculation"] == summary["coupon"] == {"PASS": 1}
    assert summary["fixed_gift"] == summary["price"] == {"UNKNOWN": 1}
    assert summary["stock"] == {"NOT_APPLICABLE": 1}


def test_sit_only():
    env = {
        "ENV_ORIGIN": "sit",
        "OPS_BIORE_REVIEW_CONFIG_JSON": json.dumps({
            "public_origin": CONFIG.public_origin, "core_origin": CONFIG.core_origin,
            "brand_id": SCOPE[0], "application_id": SCOPE[1],
            "workspace_secret_env": "OPS_P4_BIORE_WORKSPACE_SECRET",
        }),
        "OPS_P4_BIORE_WORKSPACE_SECRET": urlsafe_b64encode(bytes(32)).decode().rstrip("="),
        "OPS_BUSINESS_CORE_WORKLOAD_SECRET": urlsafe_b64encode(bytes(range(32))).decode().rstrip("="),
    }
    with pytest.raises(ValueError):
        load_sit_config({**env, "ENV_ORIGIN": "prod"})
    with TestClient(create_sit_app(env)) as client:
        assert client.get("/api/health").json()["modules"] == ["biore-review"]

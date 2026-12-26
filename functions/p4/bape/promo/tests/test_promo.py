from hashlib import sha256
from io import BytesIO
import json
from unittest.mock import Mock
from zipfile import ZipFile

from fastapi.testclient import TestClient
import httpx
from openpyxl import load_workbook
import pytest

from p4.bape.promo.bundle import bundle
from p4.bape.promo.engine import SCOPE, preview
from p4.bape.promo.service import BapePromoModule, PREFIX
from p4.bape.promo.workbook import _fields, _layout
from p4.bape.promo.xlsx import WorkbookError
from p4.bape.sit_runtime import PromoWorkspaceClient, create_sit_app
from p4.bape.tests.test_bape_review import ORIGIN, SCOPE_FIELDS, Workspace, xlsx
from p4.core_files import FileArchiveError
from p4.runtime_base import ReviewServiceConfig, create_review_service_app
from p4.workspace_store import CoreWorkspaceStore


START, END = "2026-12-26 12:00", "2026-12-28 12:00"
PRODUCT = "0000000000001"


def source(kind="COUPON", *, settings=None, rows=None):
    fields = {**_fields(kind), "活动名称": "冬季", "资料核对时间": START}
    tables = {k: [v] for k, v in _layout(kind).items()}
    if kind == "PRICE":
        fields["调价粒度"] = "PLU"
        tables["调价清单"].append([PRODUCT, "", "99.50"])
        tables["原价快照"].append([PRODUCT, PRODUCT + "A", "1", "2", "110", "120", "启用中", "标准价格"])
    elif kind == "SALE":
        fields.update(活动标签="冬季", 专区标签="常规", 标签属性编号="6", 原导航数量="0")
        tables["参活商品"].append(["0001", "五折", "男", "上装", "99", "销售中", "130", "旧"])
        tables["分区小类"].append(["五折", "男", "上装", "男装"])
        for index, tag in enumerate(("冬季", "常规", "五折", "男装", "旧"), 1):
            tables["标签对照"].append([tag, str(index)])
        for tag in ("五折", "男装"):
            tables["新导航"].append(["五折", tag, tag, "封面", "是"])
    else:
        fields.update(领取开始=START, 领取截止=END, 付款开始=START, 付款截止=END, 发行量="10",
                      每人限领="1", 门槛单位="金额", 优惠方式="减元", 活动操作="替换商品清单",
                      原活动编号="001", 原清单版本="v1", 原商品总数="2")
        if kind == "COUPON":
            fields["使用渠道"] = "小程序"
        tables["档位"].append(["100", "20"])
        tables["原清单"].extend([["0001"], ["0002"]])
        tables["参活商品"].extend([["0002"], ["0003"]])
    fields.update(settings or {})
    tables["活动设置"].extend([key, value, ""] for key, value in fields.items())
    for sheet, data in (rows or {}).items():
        tables[sheet][1:] = data
    return xlsx(tables)


def test_direct_and_invalid_inputs():
    result = preview(source("PRICE"), "PRICE", "owner")
    assert result["rows"][0]["difference"] == "-10.50"
    for price in ("=1+1", "0", "-1", "0.001", "1e2", "NaN"):
        with pytest.raises(WorkbookError):
            preview(source("PRICE", rows={"调价清单": [[PRODUCT, "", price]]}), "PRICE", "owner")
    for settings in ({"中台范围": "23"}, {"每人限领": "11"}, {"原商品总数": "1"}):
        with pytest.raises(WorkbookError):
            preview(source(settings=settings), "COUPON", "owner")


def test_import_limit():
    rows = [[str(i)] for i in range(10_001)]
    assert len(preview(source(rows={"参活商品": rows[:-1]}), "COUPON", "e")["rows"]) == 10_000
    with pytest.raises(WorkbookError, match="10000"):
        preview(source(rows={"参活商品": rows}), "COUPON", "e")


def test_sale_columns_and_blockers():
    result = preview(source("SALE"), "SALE", "e")
    assert result["navigation"][0]["after"]["link"].endswith("propIds=6-3")
    with ZipFile(BytesIO(bundle(result))) as archive:
        for name, col, value in (("专区标签.xlsx", "V", "旧,冬季,五折,男装,常规"), ("专区售价.xlsx", "H", "99.00")):
            sheet = load_workbook(BytesIO(archive.read(name)))["SPU批量编辑"]
            assert [(c.column_letter, c.value) for c in sheet[3] if c.value] == [("A", "0001"), (col, value)]
    blocked = preview(source("SALE", settings={"原导航数量": "1"}, rows={
        "原导航": [["七折", "七折", "七折", "图", "是", "/pages/plp/plp?propIds=6-4"]],
        "参活商品": [["0001", "五折", "男", "上装", "99", "销售中", "130", "未登记"]],
    }), "SALE", "e")
    assert {"NAVIGATION_LINK_MISMATCH", "NAVIGATION_GROUP_CONFLICT", "BANNER_VALUE_MISSING"} <= {
        issue["reason"] for issue in blocked["issues"]}
    with pytest.raises(WorkbookError):
        bundle(blocked)


@pytest.fixture
def service():
    core, files, auth = Workspace(), Mock(), Mock()
    auth.authenticate.return_value = "owner"
    config = ReviewServiceConfig(ORIGIN, ORIGIN, frozenset({SCOPE}))
    app = create_review_service_app(config, modules=[BapePromoModule()], authorizer=auth,
                                    store=CoreWorkspaceStore({SCOPE: core}), files=files)
    with TestClient(app) as client:
        yield client, core, files, auth


def test_archive_permissions_replay_and_retention(service):
    client, core, files, auth = service
    data = {"kind": "LADDER"}
    upload = {"file": ("input.xlsx", source("LADDER"))}
    result = client.post(PREFIX + "/preview", files=upload, data=data).json()
    assert result["delta"] == {"added": ["0003"], "removed": ["0001"], "unchanged": ["0002"]}
    assert result["read_only"] and not core.rows and not files.mock_calls
    assert auth.authenticate.call_args.kwargs["actions"] == ("view",)
    headers = {"Idempotency-Key": "one"}
    path = PREFIX + "/tasks"

    def create():
        return client.post(path, files=upload, data=data, headers=headers)

    data["preview_sha256"] = "0" * 64
    assert create().status_code == 409 and not core.rows
    data["preview_sha256"] = result["preview_sha256"]
    files.upload_archived.side_effect = ["source", FileArchiveError("UNKNOWN"), "source", "output"]
    assert create().status_code == 503
    assert len(core.rows) == 1
    task = create().json()
    assert auth.authenticate.call_args.kwargs["actions"] == ("execute", "file.upload")
    assert task["state"] == "COMPLETED" and task["retention_lifecycle"] == "TERMINAL"
    assert create().json() == task and files.upload_archived.call_count == 4
    output = files.upload_archived.call_args.args[2]
    assert files.upload_archived.call_args_list[1].args[2] == output
    with ZipFile(BytesIO(output)) as archive:
        sheet = load_workbook(BytesIO(archive.read("券商品清单.xlsx")))["商品SKU模板"]
        assert list(sheet.values)[1:] == [("0002", None), ("0003", None)]
    detail = path + "/" + task["task_id"]
    files.download_archived.return_value = output
    assert client.get(detail + "/bundle").content == output
    assert auth.authenticate.call_args.kwargs["actions"] == ("view", "file.download")
    auth.authenticate.return_value = "other"
    assert client.get(detail).status_code == client.get(detail + "/bundle").status_code == 404
    assert client.get(path).json()["items"] == []
    auth.authenticate.return_value = "owner"
    core.rows[task["task_id"]]["payload"] = {"retention_state": "DETAIL_PRUNED"}
    assert client.get(detail).json()["summary"] == result["summary"]
    response = client.get(detail + "/bundle")
    assert response.status_code == 410 and response.json()["detail"] == "FILE_RETENTION_EXPIRED"
    assert all(call.kwargs["module_id"] == "P3" for call in auth.authenticate.call_args_list)


def test_sit_composition_and_core_scope():
    cfg = {**SCOPE_FIELDS, "workspace_secret_env": "OPS_P4_BAPE_WORKSPACE_SECRET",
           "core_origin": ORIGIN, "public_origin": ORIGIN}
    app = create_sit_app({"ENV_ORIGIN": "sit", "OPS_BAPE_REVIEW_CONFIG_JSON": json.dumps(cfg),
                          cfg["workspace_secret_env"]: "A" * 43, "OPS_BUSINESS_CORE_WORKLOAD_SECRET": "B" * 42 + "A",
                          "OPS_P3_BAPE_WORKSPACE_SECRET": "C" * 42 + "A"})
    with TestClient(app) as client:
        assert client.get("/api/health").json()["modules"] == ["bape-price-review", SCOPE[1]]

    item = dict(name="test.xlsx", role="original", operation_id="op", size=1, sha256=sha256(b"a").hexdigest())

    def handle(request):
        assert request.url.path == f"/service-task-workspaces/P3/{SCOPE[1]}/{SCOPE[0]}/tasks/t/files/op"
        if request.method == "GET":
            return httpx.Response(404, json={"error": {"code": "ARCHIVE_RECEIPT_NOT_FOUND"}})
        assert request.method == "PUT" and request.content == b"a"
        return httpx.Response(201, json=dict(scope=dict(module_id="P3", application_id=SCOPE[1],
                                                       brand_id=SCOPE[0], task_id="t"),
                                             file_role="original", original_name="test.xlsx",
                                             size=1, sha256=item["sha256"], file_id="file"))

    with httpx.Client(base_url=ORIGIN, transport=httpx.MockTransport(handle)) as http:
        assert PromoWorkspaceClient(http, lambda: "test").archive_file({"task_id": "t"}, item, b"a") == "file"

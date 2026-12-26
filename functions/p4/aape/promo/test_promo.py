"""P3 workbook, authorization and workspace contract regression tests."""

from hashlib import sha256
from io import BytesIO
import json
from unittest.mock import Mock
from zipfile import ZipFile

from fastapi.testclient import TestClient
import httpx
from openpyxl import load_workbook
import pytest

from p4.aape.promo.engine import InvalidSheet, preview
from p4.aape.promo.service import AapePromoModule, AapePromoSettings, PREFIX
from p4.aape.promo.templates import bundle
from p4.aape.sit_runtime import PromoWorkspaceClient, create_sit_app
from p4.aape.tests.test_aape_review import ORIGIN, SETTINGS, Workspace, xlsx
from p4.core_files import FileArchiveError
from p4.runtime_base import ReviewServiceConfig, create_review_service_app
from p4.workspace_store import CoreWorkspaceStore


CONFIG = AapePromoSettings(**SETTINGS.model_dump(exclude={"application_id"}))
WHEN = "2026-12-01 00:00:00"


def activity(kind="普通券", **changes):
    values = {"品牌": "AAPE", "中台范围": CONFIG.brand_id, "活动名称": "冬季", "活动类型": kind,
              "资料核对时间": WHEN, "店铺编号": CONFIG.shop_id}
    tables = {}
    if kind in ("普通券", "阶梯券"):
        values.update(发放方式="非公开太阳码", 商品范围="整款全部规格", 发行量=100, 每人限领=1, 领取开始=WHEN,
                      领取截止="2026-12-02 00:00:00", 付款开始=WHEN, 付款截止="2026-12-03 00:00:00",
                      使用渠道="小程序", 门槛单位="金额", 优惠方式="减元", 活动操作="替换商品清单",
                      原活动编号="old", 原清单版本="v1", 原商品总数=2)
        fields = ["商品编码", "SKU编码"]
        tables.update(档位=[["门槛", "优惠值"], [100, 20]], 参活商品=[fields, ["001"], ["002"]],
                      原清单=[fields, ["002"], ["003"]])
    elif kind == "折扣专区":
        values.update(活动标签="冬季", 专区标签="折扣", 标签属性编号="31", 原导航数量=1)
        menu = ["折扣分层", "标签名称", "导航标题", "微信图片", "是否显示"]
        first = ["七折", "七折", "外套", "img", "是"]
        tables.update(
            参活商品=[["商品编码", "折扣分层", "性别", "分类", "目标售价", "商品状态", "原售价", "原标签"],
                  ["001", "七折", "女", "外套", "80", "销售中", "100", "已有"]],
            分区小类=[["折扣分层", "性别", "分类", "小类标签"], ["七折", "女", "外套", "专区外套"]],
            标签对照=[["标签名称", "属性值编号"], ["已有", "1"], ["冬季", "2"], ["七折", "3"],
                  ["专区外套", "4"], ["折扣", "5"]],
            新导航=[menu, first, ["七折", "专区外套", "外套", "img", "否"]],
            原导航=[menu + ["原链接"], first + ["/pages/plp/plp?propIds=31-3"]])
    else:
        tables["参活商品"] = [["商品编码", "原售价", "目标售价"], ["001", 100, 90]]
    values.update(changes)
    tables["活动设置"] = [["项目", "填写内容"], *values.items()]
    return tables


def test_coupon_delta_text_and_ladder():
    plan = preview(xlsx(activity()), CONFIG)
    assert [r["state"] for r in plan["rows"]] == ["ADDED", "UNCHANGED"]
    assert plan["removed"][0]["plu"] == "003"
    with ZipFile(BytesIO(bundle(plan))) as output:
        sheet = load_workbook(BytesIO(output.read("券商品导入.xlsx"))).active
        assert list(sheet.values)[1:] == [("001", None), ("002", None)]
        assert sheet["A2"].number_format == "@"
    tables = activity("阶梯券", 门槛单位="件数", 优惠方式="打折")
    tables["档位"][1:] = [[1, 9], [2, 8]]
    assert len(preview(xlsx(tables), CONFIG)["tiers"]) == 2
    tables["档位"][2][0] = 1
    with pytest.raises(InvalidSheet):
        preview(xlsx(tables), CONFIG)


@pytest.mark.parametrize("changes", [{"店铺编号": "999"}, {"模板上限": 50000}, {"每人限领": 101},
                                     {"原商品总数": 1}, {"付款截止": WHEN}, {"商品范围": "所有商品"}])
def test_coupon_blocks(changes):
    with pytest.raises(InvalidSheet):
        preview(xlsx(activity(**changes)), CONFIG)


def test_zone_link_label_price_and_separate_columns():
    tables = activity("折扣专区")
    plan = preview(xlsx(tables), CONFIG)
    assert plan["rows"][0]["after_banners"] == ["已有", "冬季", "七折", "专区外套", "折扣"]
    assert plan["navigation"][1]["after"]["link"].endswith("propIds=31-4")
    with ZipFile(BytesIO(bundle(plan))) as output:
        labels, prices = [list(load_workbook(BytesIO(output.read(name))).active.values) for name in output.namelist()]
        assert labels[1] == ("001", None, "已有,冬季,七折,专区外套,折扣")
        assert prices[1] == ("001", "80.00", None)
    for sheet, index, invalid in [("原导航", -1, "/pages/plp/plp?propIds=31-4"), ("原导航", 0, "折扣"),
                                  ("参活商品", -1, "未知"), ("参活商品", 4, "=100*0.8"), ("新导航", 0, "折扣")]:
        tables = activity("折扣专区")
        tables[sheet][1][index] = invalid
        with pytest.raises(InvalidSheet):
            preview(xlsx(tables), CONFIG)


@pytest.mark.parametrize("bad", ["=5+10", "NaN", "0.001", "-5", 0, "1e3"])
def test_invalid_direct_price(bad):
    tables = activity("调价直降")
    tables["参活商品"][1][2] = bad
    with pytest.raises(InvalidSheet):
        preview(xlsx(tables), CONFIG)


def test_limit_inclusive():
    tables = activity("调价直降")
    tables["参活商品"][1:] = [[str(n), 100, 90] for n in range(10000)]
    plan = preview(xlsx(tables), CONFIG)
    assert len(plan["rows"]) == 10000 and plan["rows"][0]["difference"] == "-10.00"
    tables["参活商品"].append(["extra", 20, 10])
    with pytest.raises(InvalidSheet):
        preview(xlsx(tables), CONFIG)


def test_preview_confirm_archive_download_prune_and_owner():
    core, files, auth = Workspace(), Mock(), Mock()
    auth.authenticate.return_value = "owner"
    blobs = {}

    def save(task, item, data):
        blobs[item["operation_id"]] = data
        return item["operation_id"]

    files.upload_archived.side_effect = save
    files.download_archived.side_effect = lambda request, task, item: blobs[item["file_id"]]
    app = create_review_service_app(ReviewServiceConfig(ORIGIN, ORIGIN, frozenset({CONFIG.scope})),
                                    modules=[AapePromoModule(CONFIG)], authorizer=auth,
                                    store=CoreWorkspaceStore({CONFIG.scope: core}), files=files)
    with TestClient(app) as client:
        upload = {"file": ("活动.xlsx", xlsx(activity()))}
        result = client.post(PREFIX + "/preview", files=upload)
        assert result.status_code == 200, result.text
        assert result.json()["read_only"] and not core.rows and not files.mock_calls
        assert auth.authenticate.call_args.kwargs["actions"] == ("view",)
        path = PREFIX + "/tasks"
        args = dict(files=upload, headers={"Idempotency-Key": "confirm1"},
                    data={"preview_sha256": result.json()["preview_sha256"]})
        assert client.post(path, **{**args, "files": {"file": ("活动.xlsx", xlsx(activity("调价直降")))}}).status_code == 409
        assert not core.rows
        task = client.post(path, **args).json()
        assert auth.authenticate.call_args.kwargs["actions"] == ("execute", "file.upload")
        assert task["state"] == "COMPLETED" and len(blobs) == 2
        assert client.post(path, **args).json() == task and files.upload_archived.call_count == 2
        assert len(client.get(path).json()["items"]) == 1
        detail = path + "/" + task["task_id"]
        assert client.get(detail + "/bundle").content == bundle(task["preview"])
        assert auth.authenticate.call_args.kwargs["actions"] == ("view", "file.download")
        auth.authenticate.return_value = "other"
        assert not client.get(path).json()["items"]
        assert client.get(detail).status_code == client.get(detail + "/bundle").status_code == 403
        auth.authenticate.return_value = "owner"
        core.rows[task["task_id"]]["payload"] = {"retention_state": "DETAIL_PRUNED"}
        pruned = client.get(detail).json()
        assert pruned["result"]["count"] == 2 and "bundle" not in pruned and "preview" not in pruned
        expired = client.get(detail + "/bundle")
        assert expired.status_code == 410 and expired.json()["detail"] == "FILE_RETENTION_EXPIRED"
        assert all(call.kwargs["module_id"] == "P3" for call in auth.authenticate.call_args_list)


def test_sit_and_p3_archive_contract():
    cfg = {**SETTINGS.model_dump(), "workspace_secret_env": "OPS_P4_AAPE_WORKSPACE_SECRET",
           "core_origin": ORIGIN, "public_origin": ORIGIN}
    env = {"ENV_ORIGIN": "sit", "OPS_AAPE_REVIEW_CONFIG_JSON": json.dumps(cfg),
           cfg["workspace_secret_env"]: "A" * 43, "OPS_BUSINESS_CORE_WORKLOAD_SECRET": "B" * 42 + "A",
           "OPS_P3_AAPE_WORKSPACE_SECRET": "C" * 42 + "A"}
    with TestClient(create_sit_app(env)) as app:
        assert app.get("/api/health").json()["modules"] == ["aape-price-review", "aape-promo"]
        runtime = app.app.state.review_runtime
        assert runtime.store.clients[CONFIG.scope].path.startswith("service-task-workspaces/P3/")
        assert runtime.store.clients[SETTINGS.scope].path.startswith("service-task-workspaces/P4/")
    with pytest.raises(ValueError, match="REUSE"):
        create_sit_app({**env, "OPS_P3_AAPE_WORKSPACE_SECRET": env[cfg["workspace_secret_env"]]})
    task = dict(brand_id=CONFIG.brand_id, application_id=CONFIG.application_id, task_id="abc")
    item = dict(name="a.zip", role="audit_package", operation_id="abc-bundle", size=3,
                sha256=sha256(b"zip").hexdigest())
    receipt = dict(scope={**task, "module_id": "P3"}, file_id="f", file_role="result",
                   original_name=item["name"], size=3, sha256=item["sha256"])

    def handle(request):
        assert request.url.path == f"/service-task-workspaces/P3/{CONFIG.application_id}/{CONFIG.brand_id}/tasks/abc/files/abc-bundle"
        if request.method == "GET":
            return httpx.Response(404, json={"error": {"code": "ARCHIVE_RECEIPT_NOT_FOUND"}})
        assert request.method == "PUT" and request.content == b"zip" and request.headers["X-File-Role"] == "result"
        return httpx.Response(201, json=receipt)

    with httpx.Client(base_url=ORIGIN, transport=httpx.MockTransport(handle)) as http:
        client = PromoWorkspaceClient(http, CONFIG, lambda: "test")
        assert client.archive_file(task, item, b"zip") == "f"
        receipt["scope"]["module_id"] = "P4"
        with pytest.raises(FileArchiveError):
            client.archive_file(task, item, b"zip")


def test_interrupted_upload_reuses_operation_and_never_completes_early():
    core, files, auth = Workspace(), Mock(), Mock()
    auth.authenticate.return_value = "owner"
    files.upload_archived.side_effect = ["source", FileArchiveError("RECEIPT_UNKNOWN"), "source", "package"]
    app = create_review_service_app(ReviewServiceConfig(ORIGIN, ORIGIN, frozenset({CONFIG.scope})),
                                    modules=[AapePromoModule(CONFIG)], authorizer=auth,
                                    store=CoreWorkspaceStore({CONFIG.scope: core}), files=files)
    with TestClient(app) as client:
        upload = {"file": ("direct.xlsx", xlsx(activity("调价直降")))}
        plan = client.post(PREFIX + "/preview", files=upload).json()
        path = PREFIX + "/tasks"
        args = dict(files=upload, data={"preview_sha256": plan["preview_sha256"]})
        assert client.post(path, **args).status_code == 422
        assert not core.rows
        args["headers"] = {"Idempotency-Key": "same-request"}
        assert client.post(path, **args).status_code == 503
        row, = client.get(path + "?idempotency_key=same-request").json()["items"]
        assert row["state"] == "ARCHIVING"
        assert client.get(path + "/" + row["task_id"] + "/bundle").status_code == 409
        done = client.post(path, **args).json()
        assert done["state"] == "COMPLETED" and done["task_id"] == row["task_id"] and len(core.rows) == 1
        attempts = [(call.args[1], call.args[2]) for call in files.upload_archived.call_args_list]
        assert attempts[:2] == attempts[2:]

"""RAPIDO 业务边界，使用内存 Core 回执和工作区验证实际适配层。"""

from copy import deepcopy
from datetime import date, datetime, time
from io import BytesIO
import json
from zipfile import ZIP_DEFLATED, ZipFile

from fastapi import APIRouter, HTTPException
from fastapi.testclient import TestClient
import httpx
import openpyxl
from openpyxl.utils.datetime import CALENDAR_MAC_1904, to_excel
import pytest

from p4.core_files import ServiceFileReceipt
from p4.rapido.coupon_engine import analyze_coupon_times, inspect_coupon_rules, reference_rules, validate_ids
from p4.rapido.domain import EXPECTED_ORIGIN, EXPECTED_SHOP, MERCHANT_SUBJECT, SCOPE, SHOP_ID
from p4.rapido.listing_engine import (
    expected_title, generate_products, review_listing_after, review_listing_before, to_rule_records, validate_rules,
)
from p4.rapido.price_engine import run_price_review, time_minute
from p4.rapido.promotion_engine import (
    brand_counts, compare_promotion_live, inspect_promotion_capture, preview_manual_standard,
    read_standard_file, standard_template,
)
from p4.rapido.sit_runtime import build_rapido_module, create_sit_app, load_sit_config
from p4.rapido.workbooks import build_generated_products_xlsx, read_workbook_sheets, workbook_bytes
from p4.runtime_base import ReviewServiceConfig, create_review_service_app
from p4.workspace_store import CoreWorkspaceStore, ReviewFileGateway
from platform_task_workspace import WorkspaceError


PREFIX = "/api/p4/v1/rapido"
ACTIVITY = {"rule_id": "57", "name": "春装两件折扣", "kind": "QUANTITY_DISCOUNT",
            "starts_at": "2026-02-01 00:00:00", "ends_at": "2026-02-28 23:59:59"}
MANUAL = {"scope": ACTIVITY, "coverage": "RAPIDO", "exclusion": "LIST", "excluded_codes": ["005"],
          "starts_at": "2026-02-01T00:00:00+08:00", "ends_at": "2026-02-28T23:59:59+08:00",
          "tiers": [{"threshold": "2", "value": "8.50"}], "product_scope": "SELECTED", "codes": ["001", "002"]}
KEY = {"Idempotency-Key": "review-1"}


def sheets(*rows, name="复核", mac=False):
    return [{"name": name, "rows": list(rows), "date1904": mac}]


def workbook(*rows, mac=False):
    book = openpyxl.Workbook()
    if mac:
        book.epoch = CALENDAR_MAC_1904
    for row in rows:
        book.active.append(row)
    return workbook_bytes(book)


def replace_xml(data, member, old, new):
    buffer = BytesIO()
    with ZipFile(BytesIO(data)) as source, ZipFile(buffer, "w", ZIP_DEFLATED) as dest:
        for name in source.namelist():
            content = source.read(name)
            if name == member:
                assert old in content
                content = content.replace(old, new)
            dest.writestr(name, content)
    return buffer.getvalue()


def test_formula_cache_dates_and_literal_output(monkeypatch):
    def no_disk(*args, **kwargs):
        pytest.fail("不应使用临时工作表")
    monkeypatch.setattr("openpyxl.worksheet._writer.create_temporary_file", no_disk)
    data = workbook(["=1+2", date(2026, 1, 2), time(12), datetime(2026, 1, 2, 9, 10)], mac=True)
    sheet = read_workbook_sheets(data)[0]
    assert sheet["date1904"] and sheet["rows"][0] == [
        "#未缓存结果", to_excel(date(2026, 1, 2), CALENDAR_MAC_1904), .5,
        to_excel(datetime(2026, 1, 2, 9, 10), CALENDAR_MAC_1904)]
    with pytest.raises(ValueError, match="缓存"):
        read_workbook_sheets(data, preserve_errors=False)
    path = "xl/worksheets/sheet1.xml"
    with ZipFile(BytesIO(data)) as archive:
        xml = archive.read(path)
        empty = xml[xml.index(b"</f>"):xml.index(b"</c>")]
    cached = replace_xml(data, path, empty, b"</f><v>3</v>")
    assert read_workbook_sheets(cached, preserve_errors=False)[0]["rows"][0][0] == 3
    out = build_generated_products_xlsx({"rows": [["001", "=3+4"] + ["外套"] * 10]})
    row = openpyxl.load_workbook(BytesIO(out)).active[1]
    assert all(c.data_type == "s" and c.number_format == "@" for c in row)
    assert [c.value for c in row[:2]] == ["001", "=3+4"]


@pytest.mark.parametrize(("member", "old", "new"), [
    ("xl/worksheets/sheet1.xml", b'A1"', b'XFE1"'),
    ("xl/worksheets/sheet1.xml", b'row r="1"', b'row r="300001"'),
    ("xl/workbook.xml", b"<workbook ", b'<!DOCTYPE workbook><workbook '),
    ("xl/workbook.xml", b"<workbook ", b'<!ENTITY bad "x"><workbook '),
    ("xl/_rels/workbook.xml.rels", b"<Relationship ", b'<Relationship TargetMode="External" '),
    ("[Content_Types].xml", b"sheet.main+xml", b"sheet.macroEnabled.main+xml"),
])
def test_unsafe_workbook(member, old, new):
    raw = replace_xml(workbook(["x"]), member, old, new)
    with pytest.raises(ValueError):
        read_workbook_sheets(raw)


def test_zip_member_and_input_limits():
    buf = BytesIO()
    with ZipFile(buf, "w", ZIP_DEFLATED) as archive:
        for i in range(2001):
            archive.writestr(f"{i}.xml", b"x")
    for raw in (buf.getvalue(), b"0" * (10 * 1024**2 + 1)):
        with pytest.raises(ValueError):
            read_workbook_sheets(raw)


def rules():
    return [
        {"sheet": "颜色编码&规格值", "rows": [{"B3": "10", "C3": "象牙色", "D3": "0"}]},
        {"sheet": "尺码编码&规格值", "rows": [
            {"T4": "160", "U4": "160/84A(160)", "V4": "160/84A(160)",
             "Z4": "160", "AA4": "160/80A(160)", "AB4": "160/80A(160)"},
            {"T5": "165", "U5": "165/88A(165)", "V5": "165/88A(165)"},
            {"T6": "170", "U6": "170/92A(170)", "V6": "170/92A(170)"},
        ]},
        {"sheet": "商品所属分类id", "rows": [{"E3": "11", "F3": "上装", "G3": 42}]},
    ]


def test_rules_generation_and_review_without_year():
    assert to_rule_records(sheets([], ["", "x"]))[0]["rows"] == [{"B2": "x"}]
    with pytest.raises(ValueError):
        validate_rules(rules() + [rules()[0]])
    with pytest.raises(ValueError):
        validate_rules(rules()[:-1])
    raw = sheets(["SKU", "商品名称", "品牌价"], ["BF26110010160", "【新品】透气 RAPIDO象牙色26春外套", 599])
    old = generate_products(raw, rules(), "old")["sheets"][0]
    assert old["rows"][1][5:7] == ["160/80A(160)"] * 2
    assert old["rows"][1][8] == "【透气】 RAPIDO 26春夏新款外套"
    assert expected_title("【轻薄】BEANPOLE2026年冬季针织", rules())["expected"] == "【轻薄】 BEANPOLE 2026年秋冬新款针织"
    original = sheets(["商家编码", "货号", "标题", "吊牌价"], ["other", "02", "冬装", 99])
    before = review_listing_before([old], rules(), "old", original)
    assert before["counts"] == {"一致": 11, "不一致": 0, "冲突": 0, "待确认": 0, "缺失": 1}
    old["rows"][1][8] = "RAPIDO26春夏新款外套"
    old["rows"][1][3] = "#未缓存结果"
    result = review_listing_before([old], rules(), "old")
    assert result["counts"]["不一致"] == result["counts"]["待确认"] == 1
    raw[0]["rows"][1][0] = "BF26110010175"
    assert generate_products(raw, rules())["sheets"][0]["rows"][1][5] == "175/96A(175)"
    broken = rules()
    broken[1]["rows"][2]["U6"] = "170/91A(170)"
    assert len(generate_products(raw, broken)["issues"]) == 2


def test_listing_after_price_fallback_and_follow():
    backend = sheets(["款号", "SKU", "商品名称", "商品分类", "吊牌价", "促销价", "套装商品", "使用红包", "一次提成比例"],
                     ["01", "S", "RAPIDO GOLF轻薄夹克", "上装", 600, 600, "是", "不可用", "5%"])
    listing = sheets(["商品货号", "SKU", "商品名称", "所属分类id,只填id号即可(42:上装)", "吊牌价", "套装商品", "售卖类型"],
                     ["01", "S", "RAPIDO轻薄 GOLF夹克", 42, 600, 1, 0])
    follow = sheets(["货号", "允许使用红包", "待核项"], ["01", 0, 9])
    commission = sheets(["商品货号", "一次分成比例"], ["01", ""])
    result = review_listing_after(backend, listing, follow=follow, commission=commission, mapping={"0": "不可用"})
    status = {r["field"]: r["status"] for r in result["results"]}
    for name in ("商品名称", "商品分类", "套装商品", "促销价", "使用红包", "一次提成比例"):
        assert status[name] == "一致"
    assert status["售卖类型"] == status["待核项"] == "待确认"
    price = sheets(["商品货号", "销售价", "促销价/换购价"], ["01", 600, 550])
    changed = review_listing_after(backend, listing, price)
    promos = [r for r in changed["results"] if r["field"] == "促销价"]
    assert len(promos) == 1 and promos[0]["kind"] == "调价清单" and promos[0]["status"] == "不一致"


def test_price_multiple_skus_and_wall_minutes():
    dt = datetime(2026, 2, 1, 9, 8, 50)
    backend = sheets(["款号", "SKU", "吊牌价", "售价", "促销开始时间", "促销结束时间"],
                     ["01", "S", 299, 199, "2026/2/1 9:08", "2026/2/2 9:08"],
                     ["01", "M", -1, 199, "2026/2/1 9:08:01", "#未缓存结果"])
    price = sheets(["SPU", "吊牌价", "页面价"], ["01", 299, 199], ["01", 299, 210], ["02", 99, 19])
    times = read_workbook_sheets(workbook(["商品货号", "开始时间", "结束时间"],
                                         ["01", dt, datetime(2026, 2, 2, 9, 8)], mac=True))
    result = run_price_review(backend, price, times)
    assert result["sourceOnly"] == ["02"]
    assert result["counts"] == {"一致": 4, "不一致": 0, "冲突": 2, "待确认": 2, "缺失": 0}
    assert time_minute(60) is None and time_minute(1) == "1900-01-01 00:00"
    assert time_minute("2026-02-29 00:00") is None
    times[0]["rows"][1][1:] = reversed(times[0]["rows"][1][1:])
    assert run_price_review(backend, time=times)["counts"]["待确认"] == 4


def test_coupon_fixed_fields_take_precedence_and_touching_windows():
    records = [{"fields": {"优惠券类型": "折扣优惠券", "是否折上折": "否", "有效期—开始时间": f"2026-02-01 {a}:00",
                           "有效期—结束时间": f"2026-02-01 {b}:00"}} for a, b in ((1, 3), (2, 4), (3, 5))]
    checks = inspect_coupon_rules(records[0], reference_rules({"折扣优惠券": {"是否折上折": "否"}}))
    assert any(c["fixed"] and c["status"] == "different" and c["field"] == "是否折上折" for c in checks)
    records.extend([{"fields": {"有效期类型": "领取后", "有效期（天）": "3"}},
                    {"publicationStatus": "草稿", "fields": {"有效期类型": "规定时间"}}])
    times = analyze_coupon_times(records, datetime(2026, 2, 1, 2, 30))
    assert times["overlapCount"] == 2 and times["boundaryCount"] == 1
    assert times["relativeCount"] == times["unpublishedCount"] == times["upcomingCount"] == times["pendingCount"] == 1
    for invalid in ([], ["1", "1"], ["1&act"], [True], list(map(str, range(501)))):
        with pytest.raises(ValueError):
            validate_ids(invalid)


def filled():
    book = openpyxl.load_workbook(BytesIO(standard_template(ACTIVITY, coverage="RAPIDO")))
    for addr, value in {"B8": ACTIVITY["starts_at"], "B9": ACTIVITY["ends_at"], "B10": "指定货号",
                        "B11": "有排除", "B15": "2", "C15": "8.5"}.items():
        book.active[addr] = value
    goods = book.worksheets[1]
    goods["B5"], goods["B6"], goods["C5"] = "002", "001", "005"
    return book


@pytest.mark.parametrize("bad", ["formula", "hidden", "column", "merged", "gap", "overlap", "precision", "numeric"])
def test_strict_promotion_template(bad):
    book = filled()
    sheet, goods = book.worksheets
    if bad == "formula":
        sheet["C15"] = "=3+2"
    elif bad == "hidden":
        sheet.row_dimensions[15].hidden = True
    elif bad == "column":
        goods.column_dimensions["C"].hidden = True
    elif bad == "merged":
        goods.merge_cells("B5:B6")
    elif bad == "gap":
        goods["C7"] = "007"
    elif bad == "overlap":
        goods["C5"] = "002"
    elif bad == "numeric":
        goods["B5"] = 2
    else:
        sheet["C15"] = 8.5
    raw = workbook_bytes(book)
    if bad == "precision":
        raw = replace_xml(raw, "xl/worksheets/sheet1.xml", b"<v>8.5</v>", b"<v>8.5000000000000001</v>")
    with pytest.raises(ValueError):
        read_standard_file(raw, ACTIVITY, coverage="RAPIDO")


def packet():
    fixed = {"act": "update", "rule_type": "0", "condition_type": "2", "rule_id": ACTIVITY["rule_id"],
             "rule_name": ACTIVITY["name"], "start_time": ACTIVITY["starts_at"], "end_time": ACTIVITY["ends_at"],
             "time_type": "0", "limit_weekdays": "[]", "limit_days": "[]", "valid_start_time": "00:00:00",
             "valid_end_time": "23:59:59", "goods_ids": '{"4":"4","9":"9"}', "condition_number[12]": "2",
             "gift_val[7][12][6]": "8.5"}
    fields = [{"name": k, "value": v, "checked": None} for k, v in fixed.items()]
    for k, v, checked in (("is_all_goods", "1", False), ("is_all_goods", "0", True), ("user_rank[]", "1", True),
                          ("gift_type[7][12][6]", "6", True), ("is_enable", "on", False)):
        fields.append({"name": k, "value": v, "checked": checked})
    for key in ("is_limit", "is_allow_coupon", " is_allow_point", "is_allow_cashcoupon", "restore_market_price",
                "is_allow_redpack", "is_allow_balance"):
        fields.append({"name": key, "value": "1", "checked": key == "is_allow_coupon"})
    before = {"subject": MERCHANT_SUBJECT, "fields": fields}
    return {"before": before, "after": deepcopy(before),
            "selection": {"error": 0, "count": 2, "goods_obj": fixed["goods_ids"], "rapido_titles": 2,
                          "beanpole_titles": 0, "rows": [{"code": "001", "id": "4", "checked": True},
                                                        {"code": "005", "id": "9", "checked": True}]}}


def test_dynamic_tiers_exclusions_and_no_false_pass():
    capture = packet()
    content = preview_manual_standard(MANUAL)
    actual = inspect_promotion_capture(ACTIVITY, capture)["actual"]
    assert brand_counts(capture["selection"], {"filters": ["190"]}) is None
    result = compare_promotion_live(content, actual, "2026-03-02T00:00:00+08:00", coverage="RAPIDO", brand_evidence=None)
    assert result["missing_codes"] == ["002"] and result["extra_codes"] == result["excluded_selected"] == ["005"]
    assert result["differences"] == [] and any("已结束" in reason for reason in result["issues"])
    actual["codes"] = ["001", "002"]
    assert compare_promotion_live(content, actual, "2026-03-02T00:00:00+08:00", coverage="RAPIDO",
                                  brand_evidence=None)["outcome"] == "UNKNOWN"
    capture["selection"]["rows"].pop()
    with pytest.raises(ValueError):
        inspect_promotion_capture(ACTIVITY, capture)
    capture = packet()
    for side in ("before", "after"):
        next(i for i in capture[side]["fields"] if i["name"].startswith("gift_val"))["name"] = "gift_val[9][12][6]"
    with pytest.raises(ValueError):
        inspect_promotion_capture(ACTIVITY, capture)


class MemoryCore:
    """Simulate the wire protocol, including summary-only pages and uncertain receipts."""

    def __init__(self):
        self.tasks = {}
        self.receipts = {}
        self.content = {}
        self.lost = False
        self.uploads = []
        self.actions = {"view", "execute", "file.upload"}

    def authenticate(self, request, *, brand_id, application_id, actions):
        assert (brand_id, application_id) == SCOPE
        if not self.actions.issuperset(actions):
            raise HTTPException(403, "PERMISSION_DENIED")
        return request.headers.get("Employee", "one")

    def create(self, task_id, owner, key, fingerprint, payload, summary):
        for task in self.tasks.values():
            if (owner, key) == (task["employee_id"], task["idempotency_key"]):
                if task["request_sha256"] != fingerprint:
                    raise WorkspaceError(409, "IDEMPOTENCY_CONFLICT")
                return deepcopy(task)
        self.tasks[task_id] = {"task_id": task_id, "employee_id": owner, "idempotency_key": key,
                               "request_sha256": fingerprint, "payload": deepcopy(payload),
                               "summary": deepcopy(summary), "revision": 1}
        return self.get(task_id)

    def get(self, task_id):
        if task_id not in self.tasks:
            raise WorkspaceError(404, "TASK_NOT_FOUND")
        return deepcopy(self.tasks[task_id])

    def list(self, owner, *, cursor, idempotency_key):
        items = [{"employee_id": owner, "summary": deepcopy(item["summary"])}
                 for item in self.tasks.values() if item["employee_id"] == owner
                 and (not idempotency_key or idempotency_key == item["idempotency_key"])]
        i = int(cursor)
        return {"items": items[i:i+1], "next_cursor": str(i+1) if i+1 < len(items) else None}

    def replace(self, task_id, revision, payload, summary):
        if self.tasks[task_id]["revision"] != revision:
            raise WorkspaceError(409, "REVISION_CONFLICT")
        self.tasks[task_id].update(payload=deepcopy(payload), summary=deepcopy(summary), revision=revision+1)
        return self.get(task_id)

    def receipt(self, scope, operation_id):
        return self.receipts.get(operation_id)

    def upload(self, scope, operation_id, *, name, role, content, sha256):
        assert scope["task_id"] in self.tasks
        self.uploads.append(operation_id)
        if self.lost:
            self.lost = False
            raise httpx.ReadTimeout("response lost")
        item = ServiceFileReceipt(operation_id, "file-" + operation_id, len(content), sha256, role, name)
        self.receipts[operation_id] = item
        self.content[operation_id] = content
        return item

    def read_original(self, scope, operation_id, *, expected_size, expected_sha256):
        return self.content[operation_id]


@pytest.fixture
def service():
    core = MemoryCore()
    config = ReviewServiceConfig("https://test.example", "https://test.example", frozenset({SCOPE}))
    app = create_review_service_app(config, modules=[build_rapido_module()], authorizer=core,
                                    files=ReviewFileGateway(core), store=CoreWorkspaceStore({SCOPE: core}))
    with TestClient(app) as client:
        yield client, core


def test_original_receipt_recovery_permissions_and_retention(service):
    client, core = service
    route = PREFIX + "/price/reviews"
    backend = workbook(["款号", "吊牌价", "售价"], ["01", 77, 60])
    files = {"backend": ("后台.xlsx", backend), "price": ("价格.xlsx", workbook(["SPU", "吊牌价", "页面价"], ["01", 77, 60]))}
    core.actions.remove("file.upload")
    assert client.post(route, headers=KEY, files=files).status_code == 403
    assert not core.tasks and not core.receipts
    core.actions.add("file.upload")
    core.lost = True
    assert client.post(route, headers=KEY, files=files).status_code == 503
    tid, = core.tasks
    path = PREFIX + "/tasks/" + tid
    assert client.get(path).json()["state"] == "PREPARED"
    task = client.post(route, headers=KEY, files=files).json()
    assert task["task_id"] == tid and task["summary"]["outcome"] == "PASS"
    assert client.post(route, headers=KEY, files=files).json() == task
    assert len(core.uploads) == 3 and core.uploads[0] == core.uploads[1]
    assert client.get(path + "/files/backend").content == backend
    assert client.get(path, headers={"Employee": "two"}).status_code == 404
    assert client.get(path + "/files/backend", headers={"Employee": "two"}).status_code == 404
    assert client.post(path + "/issue-handling", json={"item_key": "1", "handled": True}).status_code == 409
    core.tasks[tid]["payload"] = {"retention_state": "DETAIL_PRUNED"}
    detail = client.get(path).json()
    assert detail["summary"]["outcome"] == "PASS" and "result" not in detail and "files" not in detail
    assert client.get(path + "/files/backend").status_code == 410
    core.actions.remove("view")
    assert client.get(path).status_code == 403


def test_old_history_keeps_latest_result_and_is_read_only(service):
    client, core = service
    task = {"task_id": "legacy", "employee_id": "one", "brand_id": SCOPE[0], "application_id": SCOPE[1],
            "shop_id": SHOP_ID, "tool": "rapido", "state": "COMPLETED", "operation": "coupon",
            "result": {"outcome": "UNKNOWN"}, "coupon_review_result": {"outcome": "PASS"},
            "review_result": {"outcome": "PASS", "complete": True}}
    archive = {"inputs": {"files": [{"file_id": "old-id", "object_id": "original", "name": "old.xlsx"}]}}
    core.create("legacy", "one", "key", "digest", {"task": task, "archive": archive}, task)
    detail = client.get(PREFIX + "/tasks/legacy").json()
    assert detail["result"]["outcome"] == "PASS" and detail["original_file"]["file_id"] == "old-id"
    assert "_pilot_archive" not in detail
    assert client.post(PREFIX + "/coupons/tasks/legacy/cancel").status_code == 409
    core.tasks["legacy"]["payload"] = {"retention_state": "DETAIL_PRUNED"}
    pruned = client.get(PREFIX + "/tasks/legacy").json()
    assert pruned["summary"]["outcome"] == "PASS" and "files" not in pruned and "result" not in pruned


def test_handling_is_append_only_and_does_not_rewrite_evidence(service):
    client, core = service
    files = {"backend": ("b.xlsx", workbook(["款号", "SKU", "一次提成比例"], ["01", "123", .2])),
             "commission": ("c.xlsx", workbook(["商品货号", "一次分成比例"], ["01", .1]))}
    task = client.post(PREFIX + "/listing-after/reviews", files=files, headers=KEY).json()
    path = PREFIX + "/tasks/" + task["task_id"] + "/issue-handling"
    for handled in (True, False):
        data = {"item_key": "123|一次提成比例", "handled": handled, "note": "特殊要求"}
        saved = client.post(path, json=data).json()
        assert saved["result"] == task["result"] and saved["summary"] == task["summary"]
        assert saved["issue_handling"][data["item_key"]]["handled"] is handled
    assert len(saved["issue_history"]) == 2 and len(core.uploads) == 2


def test_immutable_versions_manual_file_parity_and_fence(service):
    client, core = service
    base = PREFIX + "/promotions"
    preview = client.post(base + "/standards/preview-manual", json=MANUAL).json()
    data = {"scope": json.dumps(ACTIVITY), "coverage": "RAPIDO"}
    file = {"file": ("模板.xlsx", workbook_bytes(filled()))}
    parsed = client.post(base + "/standards/preview-file", files=file, data=data)
    assert parsed.status_code == 200 and parsed.json() == preview
    assert not core.uploads and not core.tasks

    def confirm(p, n, key):
        body = {k: p[k] for k in ("scope", "coverage", "content", "standard_sha256")}
        return client.post(base + "/standards/confirm", headers={"Idempotency-Key": key}, json={**body, "expected_version": n})

    def prepare():
        return client.post(base + "/reviews/prepare", headers=KEY, json={"scope": ACTIVITY}).json()

    prepared = prepare()
    assert prepared["expected_standard_version"] is None
    assert confirm(preview, 2, "bad").status_code == 409
    forged = deepcopy(preview)
    forged["content"]["standard"]["allow_points"] = True
    assert confirm(forged, 1, "forged").status_code == 422
    one = confirm(preview, 1, "first").json()
    assert one["version"] == 1 and confirm(preview, 1, "again").json() == one
    assert prepare() == prepared
    second = client.post(base + "/standards/preview-manual", json={**MANUAL, "codes": ["001"]}).json()
    assert second["next_version"] == 2 and confirm(second, 1, "conflict").status_code == 409
    assert confirm(second, 2, "second").json()["version"] == 2
    versions = client.get(base + "/standards?rule_id=57").json()["items"]
    assert [r["version"] for r in versions] == [2, 1]
    assert client.get(base + "/standards", headers={"Employee": "two"}).json()["items"] == []
    assert client.get(PREFIX + "/tasks/" + one["task_id"]).json()["content"] == preview["content"]
    capture = {"scope": ACTIVITY, "listing": {"total": 1, "pages": 1}, "packet": packet()}
    response = client.post(base + "/reviews/" + prepared["task_id"] + "/capture", json=capture)
    assert response.status_code == 409 and response.json()["detail"] == "STANDARD_VERSION_CHANGED"
    assert not core.uploads


def test_observation_without_standard_archives_report_only_once(service):
    client, core = service
    base = PREFIX + "/promotions/reviews/"
    prepared = client.post(base + "prepare", headers=KEY, json={"scope": ACTIVITY}).json()
    url = base + prepared["task_id"] + "/capture"
    capture = {"scope": ACTIVITY, "listing": {"total": 1, "pages": 1}, "packet": packet()}
    task = client.post(url, json=capture).json()
    assert task["state"] == "COMPLETED" and task["summary"]["outcome"] == "UNKNOWN"
    assert client.post(url, json=capture).json() == task and len(core.uploads) == 1


def test_coupon_pending_capture_cannot_cancel_or_overwrite(service):
    client, core = service
    route = PREFIX + "/coupons/tasks"
    task = client.post(route, headers=KEY, json={"coupon_ids": ["007"]}).json()
    path = route + "/" + task["task_id"]
    url = EXPECTED_ORIGIN + "/inno/bonus.php?act=edit&type_id=007"
    capture = {"packet": {
        "task_id": task["task_id"], "operation": "coupon", "standard_sha256": task["standard_sha256"],
        "collection_complete": True, "records": [{"url": url, "fields": {"优惠券类型": "满减券"}, "pageSchema": []}],
        "platform_identity": {"version": 1, "context_kind": "MERCHANT_GLOBAL", "subject": MERCHANT_SUBJECT,
                              "subject_selector": ".login_brand", "subject_count": 1, "coupon_ids": ["007"],
                              "expected_shop": EXPECTED_SHOP, "coupon_shop_scope": "UNKNOWN",
                              "coupon_brand_scope": "UNKNOWN", "source_url": url},
    }}
    for key, bad in (("coupon_shop_scope", "CURRENT"), ("coupon_brand_scope", "190"),
                     ("expected_shop", {**EXPECTED_SHOP, "code": "009"}), ("subject_count", True)):
        invalid = deepcopy(capture)
        invalid["packet"]["platform_identity"][key] = bad
        assert client.post(path + "/capture", json=invalid).status_code == 422
    invalid = deepcopy(capture)
    invalid["packet"]["records"][0]["url"] += "&type_id=007"
    assert client.post(path + "/capture", json=invalid).status_code == 422
    assert not core.uploads
    core.lost = True
    assert client.post(path + "/capture", json=capture).status_code == 503
    assert client.post(path + "/cancel").status_code == 409
    changed = deepcopy(capture)
    changed["packet"]["records"][0]["fields"]["优惠券名称"] = "不同内容"
    assert client.post(path + "/capture", json=changed).status_code == 409
    reviewing = client.post(path + "/capture", json=capture).json()
    assert reviewing["state"] == "REVIEWING" and core.uploads[0] == core.uploads[1]
    body = {"expected_revision": reviewing["revision"], "reviews": [{"coupon_id": "007", "status": "passed"}],
            "finalize": True}
    done = client.post(path + "/reviews", json=body).json()
    assert done["summary"]["outcome"] == "PASS"
    assert client.post(path + "/reviews", json=body).json()["detail"] == "TASK_ALREADY_FINALIZED"


def sit_env():
    return {"ENV_ORIGIN": "sit", "OPS_RAPIDO_REVIEW_CONFIG_JSON": json.dumps({
        "brand_id": SCOPE[0], "application_id": SCOPE[1], "shop_id": SHOP_ID, "public_origin": "https://portal.test",
        "core_origin": "https://core.test", "workspace_secret_env": "OPS_P4_RAPIDO_WORKSPACE_SECRET",
    })}


def test_runtime_standalone_and_composed():
    class Other:
        name = "sample"

        def build_router(self, runtime):
            return APIRouter()

    env = sit_env()
    for invalid in ("http://portal.test", "https://x@portal.test", "https://portal.test:0", "https://portal.test/a"):
        with pytest.raises(ValueError):
            load_sit_config({**env, "OPS_RAPIDO_REVIEW_CONFIG_JSON": env["OPS_RAPIDO_REVIEW_CONFIG_JSON"].replace(
                "https://portal.test", invalid)})
    with pytest.raises(ValueError):
        load_sit_config({"ENV_ORIGIN": "sit"})
    with pytest.raises(ValueError):
        create_sit_app(env)
    env.update(OPS_P4_RAPIDO_WORKSPACE_SECRET="A"*43, OPS_BUSINESS_CORE_WORKLOAD_SECRET="B"*42+"A")
    with TestClient(create_sit_app(env)) as client:
        assert client.get("/api/health").json()["modules"] == ["rapido"]
    cfg = ReviewServiceConfig("https://portal.test", "https://core.test", frozenset({SCOPE, ("example", "sample")}))
    with TestClient(create_review_service_app(cfg, modules=[Other(), build_rapido_module()])) as client:
        assert client.get("/api/health").json()["modules"] == ["sample", "rapido"]
        assert client.get(PREFIX + "/tasks").status_code == 401

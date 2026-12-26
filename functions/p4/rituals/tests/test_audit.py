import csv
from io import BytesIO, StringIO
import json
from zipfile import ZipFile

import pytest
from pydantic import ValidationError

from p4.rituals.domain import (
    CapturesSubmission, CollectionStateUpdate, StandardRow, parse_page_range, validate_channel_shops, yuan_to_minor,
)
from p4.rituals.engine import verify_rituals_batch
from p4.rituals.reports import build_audit_zip
from p4.rituals.verifier import validate_and_normalize_captures


SHOPS = {"mini_program": "42", "wechat_shop": "wx" + "1" * 16}
NOW = 1_800_000_000


def standard(code="123456", channel="mini_program"):
    return StandardRow(
        code=code, name="=商品<名称>", specification="@选项", price_minor=105,
        channels=[channel], currency="CNY", price_field="base_sale_price",
        source_regions=[{"document_sha256": "a" * 64, "page": 1, "bbox": [0, 0, 1, 1],
                         "text": code, "method": "manual"}],
    )


def mini_capture():
    shop = {"id": 42, "name": "测试店"}
    product = {"id": 2, "status": 3, "code": "item", "sku_ids": [4, 5]}
    pages = [{"page": 1, "pages": 1, "total": 1, "rows": [product]}]
    skus = [{"item_id": 2, "sku_id": sid, "sku_code": "123456", "item_code": "item",
             "store_sale_price": "1.05", "sku_status": 1} for sid in (4, 5)]
    return {
        "channel": "mini_program", "shop_before": shop, "shop_after": shop, "captured_at": NOW,
        "requested_codes": ["123456"], "before": pages, "after": pages,
        "queries": [{"code": "123456", "pages": [{"page": 1, "pages": 1, "total": 2, "rows": skus}]}],
    }


def wechat_capture():
    shop = [{"id": SHOPS["wechat_shop"], "name": "测试店"}]
    codes = ["223456", "223457", "223458"]
    page = [{"page": 1, "total": 1, "ids": ["45"]}]
    products = [{"page": 1, "total": 1, "rows": [{
        "id": "45", "status": 5, "sku_ids": ["6", "7"],
        "quotes": [{"sku_id": sid, "list_price": 105, "snapshot": "v1"} for sid in ("6", "7")],
    }]}]
    return {
        "channel": "wechat_shop", "identity_source": "account-shop-id-v1", "shop_before": shop,
        "shop_after": shop, "captured_at": NOW, "requested_codes": codes,
        "before": products, "after": products,
        "search_batches": [{"codes": group, "before": page, "after": page} for group in (codes[:2], codes[2:])],
        "details": [{"requested_id": "45", "rows": [
            {"product_id": "45", "sku_id": "6", "sku_code": codes[0], "detail_price": 105,
             "snapshot": "v1", "status": 5},
            {"product_id": "45", "sku_id": "7", "sku_code": codes[2], "detail_price": 105,
             "snapshot": "v1", "status": 1},
        ]}],
    }


def verify(*captures):
    rows = [standard(code, cap["channel"]) for cap in captures for code in cap["requested_codes"]]
    submission = CapturesSubmission(standard_sha256="0" * 64, captures=list(captures))
    catalogues = validate_and_normalize_captures(rows, submission.captures, channel_shops=SHOPS, now=NOW)
    return verify_rituals_batch(rows, catalogues, now=NOW)


def test_per_channel_scope_all_links_and_priority():
    mini = mini_capture()
    mini["queries"][0]["pages"][0]["rows"][1]["store_sale_price"] = "1.04"
    result = verify(mini, wechat_capture())
    assert result["counts"] == {"PASS": 1, "FAIL": 1, "INCOMPLETE": 2}
    assert result["status"] == "FAIL" and not result["complete"]
    matches = result["rows"][0]["channels"]["mini_program"]["matches"]
    assert [item["difference_minor"] for item in matches] == [0, -1]
    assert result["rows"][2]["channels"]["wechat_shop"]["reasons"] == ["NOT_FOUND"]
    assert result["rows"][3]["channels"]["wechat_shop"]["reasons"] == ["NOT_LIVE"]


def test_missing_price_and_non_live_are_separate():
    mini = mini_capture()
    assert verify(mini)["status"] == "PASS"
    skus = mini["queries"][0]["pages"][0]["rows"]
    skus[0].pop("store_sale_price")
    result = verify(mini)
    assert result["status"] == "INCOMPLETE"
    assert result["rows"][0]["channels"]["mini_program"]["reasons"] == ["SKU_FIELDS_INCOMPLETE"]
    skus[0].update(store_sale_price="4.00", sku_status=0)
    assert verify(mini)["status"] == "PASS"
    mini["before"][0]["rows"][0]["status"] = 1
    assert verify(mini)["rows"][0]["channels"]["mini_program"]["reasons"] == ["NOT_LIVE"]


@pytest.mark.parametrize("capture", [mini_capture, wechat_capture])
@pytest.mark.parametrize("offset", [-600, -120, 30])
def test_capture_time_includes_age_and_clock_skew_limits(capture, offset):
    cap = capture()
    cap["captured_at"] = NOW + offset
    result = verify(cap)
    assert result["rows"][0]["channels"][cap["channel"]]["status"] == "PASS"


@pytest.mark.parametrize("capture", [mini_capture, wechat_capture])
@pytest.mark.parametrize("offset", [-700, -601, 31, 120])
def test_verifier_and_engine_both_reject_out_of_window_captures(capture, offset):
    cap = capture()
    cap["captured_at"] = NOW + offset
    rows = [standard(code, cap["channel"]) for code in cap["requested_codes"]]
    captures = CapturesSubmission(standard_sha256="0" * 64, captures=[cap]).captures
    with pytest.raises(ValueError, match="INVALID_CAPTURE_TIME"):
        validate_and_normalize_captures(rows, captures, channel_shops=SHOPS, now=NOW)

    # Normalize at capture time so the engine exercises its own clock check.
    catalogues = validate_and_normalize_captures(rows, captures, channel_shops=SHOPS, now=cap["captured_at"])
    result = verify_rituals_batch(rows, catalogues, now=NOW)
    detail = result["rows"][0]["channels"][cap["channel"]]
    assert detail["status"] == "INCOMPLETE" and detail["reasons"] == ["CAPTURE_EXPIRED"]


def test_mini_substring_hits_are_only_counted_in_their_exact_query():
    mini = mini_capture()
    mini["before"][0]["rows"][0]["name"] = "商品名"
    page = mini["queries"][0]["pages"][0]
    exact, sibling = page["rows"]
    exact.update(sku_code=" 123456 ", name=None)
    sibling.update(sku_code="1234567", name=None)
    mini["requested_codes"].append("1234567")
    mini["queries"].append({"code": "1234567", "pages": [{**page, "total": 1, "rows": [sibling]}]})
    mini["queries_after"] = mini["queries"]

    result = verify(mini)
    assert result["status"] == "PASS"
    for row, sid in zip(result["rows"], ("4", "5"), strict=True):
        match, = row["channels"]["mini_program"]["matches"]
        assert (match["sku_id"], match["sku_code"], match["product_title"]) == (sid, row["code"], "商品名")


def test_mini_off_shelf_skus_do_not_inflate_live_product_count():
    mini = mini_capture()
    mini["before"][0].update(total=0, pages=0, rows=[])
    result = verify(mini)
    detail = result["rows"][0]["channels"]["mini_program"]
    assert detail["status"] == "INCOMPLETE" and detail["reasons"] == ["NOT_LIVE"]
    assert [match["live"] for match in detail["matches"]] == [False, False]


@pytest.mark.parametrize("change", [
    lambda c: c.update(queries_after=[]),
    lambda c: c["queries"][0]["pages"][0].update(pages=2),
    lambda c: c["before"][0].update(rows=c["before"][0]["rows"] * 2, total=2),
    lambda c: c["queries"][0]["pages"][0]["rows"][0].update(sku_id=5),
    lambda c: c["queries"][0]["pages"][0]["rows"][0].update(store_sale_price=1.05),
    lambda c: c.update(captured_at=float("inf")),
    lambda c: c.update(shop_after={"id": "42", "name": "换店"}),
])
def test_mini_rejects_inconsistent_evidence(change):
    cap = mini_capture()
    change(cap)
    with pytest.raises(ValueError):
        verify(cap)


@pytest.mark.parametrize("change", [
    lambda c: c["search_batches"].reverse(),
    lambda c: c["search_batches"][0]["before"][0].update(ids=["45", "45"], total=2),
    lambda c: c["search_batches"][0]["before"][0].update(page=2),
    lambda c: c["search_batches"][0]["before"][0].update(total=21),
    lambda c: c["details"][0].update(requested_id="46"),
    lambda c: c["details"][0]["rows"].pop(),
    lambda c: c["details"][0]["rows"][0].update(detail_price=104),
    lambda c: c["details"][0]["rows"][0].update(detail_price=105.0),
    lambda c: c["details"][0]["rows"][0].update(snapshot="v2"),
    lambda c: c.update(identity_source="unverified"),
])
def test_wechat_requires_shop_pagination_and_sku_consistency(change):
    cap = wechat_capture()
    change(cap)
    with pytest.raises(ValueError):
        verify(cap)


def test_capture_must_cover_every_channel():
    rows = [standard(), standard("223456", "wechat_shop")]
    captures = CapturesSubmission(standard_sha256="0" * 64, captures=[mini_capture()]).captures
    with pytest.raises(ValueError, match="CAPTURE_CHANNEL_SCOPE_MISMATCH"):
        validate_and_normalize_captures(rows, captures, channel_shops=SHOPS, now=NOW)


def test_strict_inputs():
    assert parse_page_range("3, 1-2, 3", 3) == [1, 2, 3]
    for raw in ("1-0", "1,4", "1-,2", ""):
        with pytest.raises(ValueError):
            parse_page_range(raw, 3)
    assert yuan_to_minor("10000000000.00") == 10**12
    for value in (True, 1.1, "1e2", "-1", "1.001", "10000000000.01"):
        with pytest.raises(ValueError):
            yuan_to_minor(value)
    for value in ("１２", 42, "", "7" * 65):
        with pytest.raises(ValueError):
            validate_channel_shops({**SHOPS, "mini_program": value})
    for field in ({"price_minor": True}, {"code": "１２３４５６"}, {"channels": ["wechat_shop"] * 2},
                  {"currency": "USD"}, {"specification": "\t"}, {"name": " "}, {"source_regions": []}):
        with pytest.raises(ValidationError):
            StandardRow.model_validate({**standard().model_dump(), **field})
    for field in ({"reason": '{"data":42}'}, {"response": "merchant"}, {"issue": "https://example.test"}):
        with pytest.raises(ValidationError):
            CollectionStateUpdate(phase="PAUSED", **field)


def test_repeatable_report_and_untrusted_text():
    result = verify(mini_capture())
    result["rows"][0]["channels"]["mini_program"]["shop_name"] = "\t命令"
    args = ("<script>", "run&1", "v1", NOW, result)
    data = build_audit_zip(*args)
    assert data == build_audit_zip(*args)
    with ZipFile(BytesIO(data)) as archive:
        assert json.loads(archive.read("review-result.json")) == result
        html = archive.read("review-report.html").decode()
        assert "&lt;script&gt;" in html and "<script>" not in html and "run&amp;1" in html
        report = archive.read("review-report.csv")
        assert report.startswith(b"\xef\xbb\xbf")
        records = list(csv.reader(StringIO(report.decode("utf-8-sig"))))
        assert len(records) == 3
        assert records[1][1:3] == ["'=商品<名称>", "'@选项"] and records[1][5].startswith("'\t")

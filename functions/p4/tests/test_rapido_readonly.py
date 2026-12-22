"""Offline merchant controls and independently authored synthetic business standards."""

import json
from copy import deepcopy

import pytest

from p4.rapido_promotion import compare_promotion
from p4.rapido_readonly import CaptureError, _read, inspect_capture
from p4.tools.rapido.promotion.inspect_promotion import review


def control(name, value, checked=None):
    return {"name": name, "value": value, "checked": checked}


def sample(*, amount=False, all_goods=False):
    scope = {
        "rule_id": "57", "name": "合成促销", "starts_at": "2025-12-30 09:00:00", "ends_at": "2025-12-31 23:59:59",
        "kind": "AMOUNT_OFF" if amount else "QUANTITY_DISCOUNT",
    }
    ids = '{"7":"7","19":"19"}'
    fields = [
        control("act", "update"), control("rule_type", "0"), control("rule_id", "57"), control("rule_name", "合成促销"),
        control("condition_type", "1" if amount else "2"), control("is_enable", "on", True),
        control("start_time", "2025-12-30 09:00:00"), control("end_time", "2025-12-31 23:59:59"),
        control("is_limit", "1", False), control("time_type", "0"),
        control("valid_start_time", "02:00"), control("valid_end_time", "03:00"),
        control("limit_days", "[]"), control("limit_weekdays", "[]"),
        control("user_rank[]", "22", True), control("user_rank[]", "2", True),
        control("is_allow_coupon", "1", True), control(" is_allow_point", "1", False),
        control("is_allow_cashcoupon", "1", False), control("restore_market_price", "1", False),
        control("is_allow_redpack", "1", False), control("is_allow_balance", "1", False),
        control("is_all_goods", "0", not all_goods), control("is_all_goods", "1", all_goods),
        control("goods_ids", "" if all_goods else ids),
    ]
    gift = "8" if amount else "6"
    for tier, gift_id, threshold, value in (
        ("99", "53", "100.01" if amount else "1", "0.01" if amount else "8.500"),
        ("11", "54", "200" if amount else "3", "20" if amount else "7.9999999999999999999"),
    ):
        fields.extend([
            control(f"condition_number[{tier}]", threshold),
            control(f"gift_type[{gift_id}][{tier}][{gift}]", gift, True),
            control(f"gift_val[{gift_id}][{tier}][{gift}]", value),
        ])
    form = {"subject": "三星法绅", "fields": fields}
    selection = {
        "error": 0, "count": 2, "goods_obj": '{"19":"19","7":"7"}', "rapido_titles": 1, "beanpole_titles": 1,
        "rows": [{"id": "19", "code": "0019", "checked": True}, {"id": "7", "code": "CaseX", "checked": True}],
    }
    return scope, {"before": form, "after": deepcopy(form), "selection": None if all_goods else selection}


def standard(**changes):
    return {
        "name": "合成促销", "starts_at": "2025-12-30T09:00:00+08:00", "ends_at": "2025-12-31T23:59:59+08:00",
        "kind": "QUANTITY_DISCOUNT", "tiers": [{"threshold": "1", "value": "8.5"},
                                             {"threshold": "3", "value": "7.9999999999999999999"}],
        "scope": "SELECTED", "codes": ["0019", "CaseX"],
        "enabled": True, "period": "DAILY", "time_limit": False, "members": "ALL", "allow_coupon": True,
        "allow_points": False, "allow_cash_coupon": False, "restore_market_price": False,
        "allow_red_packet": False, "allow_balance": False, **changes,
    }


def edit(packet, key, **changes):
    fields = packet["before"]["fields"]
    next(item for item in fields if item["name"] == key).update(changes)
    packet["after"] = deepcopy(packet["before"])


def test_checked_controls_preserve_order_precision_and_privacy_without_claiming_success():
    scope, packet = sample()
    original = deepcopy((scope, packet))
    report = inspect_capture(scope, packet)
    assert (scope, packet) == original
    checks = report.pop("checks")
    assert report == {
        **scope, "scope": "SELECTED", "selected_count": 2, "unique_codes": 2,
        "rapido_titles": 1, "beanpole_titles": 1, "outcome": "UNKNOWN",
        "tiers": [{"threshold": "1", "value": "8.500"}, {"threshold": "3", "value": "7.9999999999999999999"}],
    }
    assert checks == [
        {"label": label, "expected": value, "actual": value, "matched": True}
        for label, value in [("活动启用", "开启"), ("生效周期", "每天"), ("每天限时", "关闭"), ("参与会员", "全体会员"),
                             ("使用优惠券", "开启"), ("使用积分", "关闭"), ("使用现金券", "关闭"),
                             ("按商品原价计算", "关闭"), ("使用红包", "关闭"), ("使用余额", "关闭")]
    ]


@pytest.mark.parametrize("empty", ["", "{}"])
def test_amount_all_goods_has_no_selection_query(empty):
    scope, packet = sample(amount=True, all_goods=True)
    edit(packet, "goods_ids", value=empty)
    report = inspect_capture(scope, packet)
    assert report["scope"] == "ALL" and report["outcome"] == "UNKNOWN"
    assert report["tiers"] == [{"threshold": "100.01", "value": "0.01"}, {"threshold": "200", "value": "20"}]
    assert all(report[key] == 0 for key in ("selected_count", "unique_codes", "rapido_titles", "beanpole_titles"))
    packet["selection"] = sample()[1]["selection"]
    with pytest.raises(CaptureError):
        inspect_capture(scope, packet)
    packet["selection"] = None
    edit(packet, "goods_ids", value='{"7":"7"}')
    with pytest.raises(CaptureError):
        inspect_capture(scope, packet)


@pytest.mark.parametrize(("key", "checked", "label", "actual"), [
    ("is_enable", False, "活动启用", "关闭"), ("is_limit", True, "每天限时", "开启"),
    ("user_rank[]", False, "参与会员", "部分会员"), ("is_allow_coupon", False, "使用优惠券", "关闭"),
    (" is_allow_point", True, "使用积分", "开启"), ("is_allow_cashcoupon", True, "使用现金券", "开启"),
    ("restore_market_price", True, "按商品原价计算", "开启"), ("is_allow_redpack", True, "使用红包", "开启"),
    ("is_allow_balance", True, "使用余额", "开启"),
])
def test_sop_shows_current_checkbox_only(key, checked, label, actual):
    scope, packet = sample()
    edit(packet, key, checked=checked)
    report = inspect_capture(scope, packet)
    assert report["outcome"] == "UNKNOWN"
    assert [(row["label"], row["actual"]) for row in report["checks"] if not row["matched"]] == [(label, actual)]


@pytest.mark.parametrize(("key", "value"), [
    ("rule_id", "58"), ("rule_id", "５７"), ("rule_id", 57), ("rule_id", "0"), ("name", "其他"),
    ("starts_at", "2025-12-30 09:00:01"), ("ends_at", "2025-12-31 23:59:58"),
    ("kind", "AMOUNT_OFF"), ("kind", {}), ("outcome", "PASS"),
])
def test_scope_cannot_be_changed_by_merchant(key, value):
    scope, packet = sample()
    with pytest.raises(CaptureError):
        inspect_capture({**scope, key: value}, packet)


@pytest.mark.parametrize("start", ["2025-02-29 00:00:00", "2025-12-31 23:59:59", "2025-12-30T00:00:00"])
def test_invalid_shared_time_is_still_rejected(start):
    scope, packet = sample()
    scope["starts_at"] = start
    edit(packet, "start_time", value=start)
    with pytest.raises(CaptureError):
        inspect_capture(scope, packet)


def test_packet_and_reread_must_match_exactly_even_boolean_vs_numeric():
    scope, packet = sample()
    for key in ("standard", "outcome", "scope", "identity"):
        with pytest.raises(CaptureError):
            inspect_capture(scope, {**packet, key: "PASS"})
    for part in ("before", "after"):
        wrong = deepcopy(packet)
        wrong[part]["subject"] = "其他主体"
        with pytest.raises(CaptureError):
            inspect_capture(scope, wrong)
    for value in (False, 1):
        wrong = deepcopy(packet)
        next(c for c in wrong["after"]["fields"] if c["name"] == "is_enable")["checked"] = value
        with pytest.raises(CaptureError):
            inspect_capture(scope, wrong)
    packet["after"]["fields"][-1]["value"] = "5"
    with pytest.raises(CaptureError):
        inspect_capture(scope, packet)


def test_no_missing_or_duplicate_controls_and_no_undisclosed_exclusion():
    scope, packet = sample()
    for item in packet["before"]["fields"] + [control("excluded_goods", "7")]:
        for add in (False, True):
            changed = deepcopy(packet)
            rows = changed["before"]["fields"]
            if add:
                rows.append(item)
            elif item["name"] == "user_rank[]" or item not in rows:
                continue  # The number of available ranks is determined by the form.
            else:
                rows.remove(item)
            changed["after"] = deepcopy(changed["before"])
            with pytest.raises(CaptureError):
                inspect_capture(scope, changed)


@pytest.mark.parametrize(("key", "changes"), [
    ("is_enable", {"value": "1"}), ("is_limit", {"checked": None}), ("time_type", {"value": "1"}),
    ("limit_days", {"value": "[1]"}), ("limit_weekdays", {"value": ""}), ("is_all_goods", {"checked": False}),
    ("user_rank[]", {"value": "0"}), (" is_allow_point", {"name": "is_allow_point"}),
    ("rule_name", {"checked": False}), ("goods_ids", {"checked": True}), ("act", {"value": "create"}),
    ("gift_type[53][99][6]", {"checked": False}), ("gift_type[53][99][6]", {"value": "8"}),
    ("gift_val[53][99][6]", {"name": "gift_val[54][99][6]"}),
    ("gift_val[53][99][6]", {"name": "gift_val[53][99][6][0]"}),
    ("gift_val[53][99][6]", {"name": "gift_val[53][99][8]"}),
    ("gift_val[53][99][6]", {"value": "10.1"}), ("gift_val[53][99][6]", {"value": "1e6"}),
    ("condition_number[99]", {"value": "1.5"}), ("condition_number[99]", {"value": "3"}),
    ("condition_number[99]", {"name": "condition_number[0][99]"}), ("condition_number[99]", {"value": "0"}),
])
def test_reject_unknown_or_ambiguous_controls(key, changes):
    scope, packet = sample()
    edit(packet, key, **changes)
    with pytest.raises(CaptureError):
        inspect_capture(scope, packet)


@pytest.mark.parametrize("raw", [
    "", "null", "[]", "{}", '{"19":"19","7":7}', '{"019":"019","7":"7"}', '{"19":"19","7":"6"}',
    '{"19":"19","8":"8"}', '{"19":"19","7":"7","7":"7"}', '{"19":"19","７":"７"}',
])
def test_id_maps_reject_duplicates_invalid_types_and_equal_count_substitutions(raw):
    scope, packet = sample()
    changed = deepcopy(packet)
    edit(changed, "goods_ids", value=raw)
    with pytest.raises(CaptureError):
        inspect_capture(scope, changed)
    packet["selection"]["goods_obj"] = raw
    with pytest.raises(CaptureError):
        inspect_capture(scope, packet)


@pytest.mark.parametrize("changes", [
    {"count": 1}, {"count": 2.0}, {"error": False}, {"error": 1}, {"rows": []}, {"rows": {}},
    {"rapido_titles": 3}, {"beanpole_titles": -1}, {"rapido_titles": True}, {"extra_page": True},
])
def test_selection_integrity(changes):
    scope, packet = sample()
    packet["selection"].update(changes)
    with pytest.raises(CaptureError):
        inspect_capture(scope, packet)


@pytest.mark.parametrize("changes", [
    {"id": "7"}, {"id": "8"}, {"id": 19}, {"checked": 1}, {"checked": False}, {"code": " CaseX "},
    {"code": ""}, {"code": "AB CD"}, {"code": "AB\u200bCD"}, {"code": None}, {"title": "商品名"},
])
def test_row_integrity_and_no_error_echo(changes):
    scope, packet = sample()
    packet["selection"]["rows"][0].update(changes)
    with pytest.raises(CaptureError) as error:
        inspect_capture(scope, packet)
    assert "CaseX" not in str(error.value) and "商品名" not in str(error.value)


def test_unregistered_activity_cannot_be_approved_by_the_caller():
    scope, packet = sample()
    for activity in ("57", "58"):
        scope["rule_id"] = activity
        edit(packet, "rule_id", value=activity)
        assert inspect_capture(scope, packet)["outcome"] == "UNKNOWN"
        with pytest.raises(CaptureError, match="未登记"):
            review({"scope": scope, "packet": packet})
        with pytest.raises(ValueError):
            review({"scope": scope, "packet": packet, "coverage": "RAPIDO_BEANPOLE"})


@pytest.mark.parametrize("end", ["", "25:00", "02:00", "01:59", "02:00:10"])
def test_enabled_time_window_must_be_unambiguous(end):
    scope, packet = sample()
    edit(packet, "is_limit", checked=True)
    edit(packet, "valid_end_time", value=end)
    with pytest.raises(CaptureError, match="每天限时"):
        inspect_capture(scope, packet)


def test_offline_comparison_is_separate_from_the_readonly_report():
    scope, packet = sample()
    actual, *_ = _read(scope, packet)
    assert compare_promotion(standard(), actual, complete=True)["outcome"] == "PASS"
    expected = standard(codes=["19", "casex"], ends_at="2025-12-31T23:59:58+08:00", allow_balance=True)
    expected["tiers"][1]["value"] = "8"
    result = compare_promotion(expected, actual, complete=True)
    assert result["outcome"] == "FAIL"
    assert len(result["missing_codes"]) == len(result["extra_codes"]) == 2
    assert {row["field"] for row in result["differences"]} == {"结束时间", "使用余额", "第2档优惠"}
    report = inspect_capture(scope, packet)
    assert report["outcome"] == "UNKNOWN" and "CaseX" not in json.dumps(report)


def test_large_selection_requires_the_last_row_and_exact_same_set():
    scope, packet = sample()
    ids = {str(i): str(i) for i in range(1, 12001)}
    rows = [{"id": key, "code": key.zfill(6), "checked": True} for key in ids]
    selection = packet["selection"]
    selection.update(count=len(rows), goods_obj=json.dumps(ids), rows=rows)
    edit(packet, "goods_ids", value=selection["goods_obj"])
    assert inspect_capture(scope, packet)["selected_count"] == 12000
    rows[-1]["id"] = "12001"
    with pytest.raises(CaptureError):
        inspect_capture(scope, packet)
    rows.pop()
    with pytest.raises(CaptureError):
        inspect_capture(scope, packet)

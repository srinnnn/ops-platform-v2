"""Synthetic confirmed standards and independently read RAPIDO settings."""

from copy import deepcopy

import pytest

from p4.rapido_promotion import compare_promotion


def settings(**changes):
    return {
        "name": "跨年促销", "starts_at": "2026-12-31T12:01:00+08:00", "ends_at": "2027-01-01T00:00:01+08:00",
        "kind": "AMOUNT_OFF", "tiers": [
            {"threshold": "100.00", "value": "10.00"},
            {"threshold": "200.00", "value": "25.00"},
            {"threshold": "300.00", "value": "45.00"},
        ],
        "scope": "SELECTED", "codes": ["001", "Ab", "ab"],
        "enabled": True, "period": "DAILY", "time_limit": False, "members": "ALL", "allow_coupon": True,
        "allow_points": False, "allow_cash_coupon": False, "restore_market_price": False,
        "allow_red_packet": False, "allow_balance": False, **changes,
    }


def standard(**changes):
    return settings(schema="rapido-promotion-v1", state="DRAFT", brand_id="synthetic", shop_id="local", **changes)


def test_decimal_amounts_reordered_codes_and_independent_inputs():
    actual = settings(codes=["ab", "001", "Ab"])
    actual["tiers"][1] = {"threshold": "0200", "value": "25.0"}
    expected = standard()
    before = deepcopy((expected, actual))
    assert compare_promotion(expected, actual, complete=True) == {
        "outcome": "PASS", "differences": [], "missing_codes": [], "extra_codes": [], "issues": [],
    }
    assert before == (expected, actual)


def test_all_products_quantity_discount_preserves_precision():
    options = {"kind": "QUANTITY_DISCOUNT", "scope": "ALL", "codes": []}
    expected = standard(**options, tiers=[{"threshold": "2", "value": "8.5"}])
    actual = settings(**options, tiers=[{"threshold": "02", "value": "8.500"}])
    assert compare_promotion(expected, actual, complete=True)["outcome"] == "PASS"
    actual["tiers"][0]["value"] = "8.5000000000000000000000000000001"
    result = compare_promotion(expected, actual, complete=True)
    assert result["outcome"] == "FAIL"
    assert result["differences"] == [{
        "field": "第1档优惠", "expected": "满2件打8.5折", "actual": "满2件打8.5000000000000000000000000000001折",
    }]


@pytest.mark.parametrize("key", [key for key, value in settings().items() if type(value) is bool])
def test_every_switch_needs_an_explicit_boolean(key):
    actual = settings()
    actual[key] = not actual[key]
    result = compare_promotion(standard(), actual, complete=True)
    assert result["outcome"] == "FAIL"
    difference, = result["differences"]
    assert {difference["expected"], difference["actual"]} == {"开启", "关闭"}
    actual[key] = int(not actual[key])
    assert compare_promotion(standard(), actual, complete=True)["outcome"] == "UNKNOWN"


def test_name_members_and_one_second_at_each_end():
    actual = settings(name="年末促销", members="PARTIAL", starts_at="2026-12-31T12:01:01+08:00",
                      ends_at="2027-01-01T00:00:00+08:00")
    result = compare_promotion(standard(), actual, complete=True)
    assert result["outcome"] == "FAIL"
    assert {row["field"]: (row["expected"], row["actual"]) for row in result["differences"]} == {
        "活动名称": ("跨年促销", "年末促销"), "参与会员": ("全体会员", "部分会员"),
        "开始时间": ("2026-12-31 12:01:00+08:00", "2026-12-31 12:01:01+08:00"),
        "结束时间": ("2027-01-01 00:00:01+08:00", "2027-01-01 00:00:00+08:00"),
    }


def test_scope_and_kind_do_not_imply_code_differences():
    actual = settings(scope="ALL", codes=[], kind="QUANTITY_DISCOUNT", tiers=[{"threshold": "3", "value": "8"}])
    result = compare_promotion(standard(), actual, complete=True)
    assert result["outcome"] == "FAIL"
    assert {"field": "商品范围", "expected": "指定货号", "actual": "全部商品"} in result["differences"]
    assert {"field": "优惠类型", "expected": "满减", "actual": "满件折"} in result["differences"]
    assert result["missing_codes"] == result["extra_codes"] == []


def test_tier_changes_and_missing_middle_tier_do_not_shift_later_tiers():
    actual = settings()
    actual["tiers"][1] = {"threshold": "215", "value": "30"}
    result = compare_promotion(standard(), actual, complete=True)
    assert result["outcome"] == "FAIL"
    assert result["differences"] == [
        {"field": "第2档优惠", "expected": "满200.00元减25.00元", "actual": "满215.00元减30.00元"},
    ]
    del actual["tiers"][1]
    result = compare_promotion(standard(), actual, complete=True)
    assert result["outcome"] == "FAIL"
    assert result["differences"] == [
        {"field": "第2档优惠", "expected": "满200.00元减25.00元", "actual": "未配置"},
    ]
    result = compare_promotion(standard(tiers=actual["tiers"]), settings(), complete=True)
    assert result["outcome"] == "FAIL"
    assert result["differences"] == [
        {"field": "多出的优惠档位", "expected": "未配置", "actual": "满200.00元减25.00元"},
    ]


def test_12000_items_same_count_last_code_swapped_and_last_page_missing():
    codes = [f"{i:06d}" for i in range(12000)]
    expected = standard(codes=codes)
    actual = settings(codes=codes.copy())
    assert compare_promotion(expected, actual, complete=True)["outcome"] == "PASS"
    actual["codes"][-1] = "11999"
    result = compare_promotion(expected, actual, complete=True)
    assert result["outcome"] == "FAIL"
    assert result["missing_codes"] == ["011999"]
    assert result["extra_codes"] == ["11999"]
    del actual["codes"][-100:]
    result = compare_promotion(expected, actual, complete=False, reason="末页商品未读全。")
    assert result["outcome"] == "UNKNOWN"
    assert result["missing_codes"] == result["extra_codes"] == []
    assert result["issues"] == ["末页商品未读全。"]


def test_incomplete_read_retains_observed_differences_only():
    actual = settings(codes=["ab", "AB"], allow_coupon=False)
    actual["tiers"][0]["value"] = "8"
    del actual["tiers"][1]["value"]
    result = compare_promotion(standard(), actual, complete=False)
    assert result["outcome"] == "UNKNOWN"
    assert {row["field"] for row in result["differences"]} == {"使用优惠券", "第1档优惠"}
    assert result["missing_codes"] == []
    assert result["extra_codes"] == ["AB"]
    assert result["issues"]


def test_known_threshold_diff_survives_missing_benefit_in_same_tier():
    actual = settings()
    actual["tiers"][1] = {"threshold": "210"}
    result = compare_promotion(standard(), actual, complete=True)
    assert result["outcome"] == "UNKNOWN"
    assert result["differences"] == [
        {"field": "第2档优惠", "expected": "满200.00元减25.00元", "actual": "满210.00元优惠待核实"},
    ]


def test_missing_read_returns_one_actionable_reason():
    reason = "未能核实店铺、活动或完整配置，请核实后重新复查。"
    result = compare_promotion(standard(), {}, complete=False, reason=reason)
    assert result == {"outcome": "UNKNOWN", "differences": [], "missing_codes": [], "extra_codes": [],
                      "issues": [reason]}


@pytest.mark.parametrize("field", settings().keys())
def test_each_business_field_is_required_on_both_sides(field):
    expected, actual = standard(), settings()
    del actual[field]
    assert compare_promotion(expected, actual, complete=True)["outcome"] == "UNKNOWN"
    del expected[field]
    assert compare_promotion(expected, settings(), complete=True)["outcome"] == "UNKNOWN"


@pytest.mark.parametrize("changes", [
    {"period": "WEEKLY"}, {"members": "UNKNOWN"}, {"kind": []}, {"scope": {}}, {"name": " \n"},
    {"starts_at": "2026-12-31T12:01:00Z"}, {"ends_at": "2027-02-30T00:00:01+08:00"},
    {"ends_at": "2026-12-31T12:00:59+08:00"}, {"starts_at": "2026-12-31T12:01:00.001+08:00"},
    {"tiers": []}, {"tiers": [None]}, {"tiers": [{"value": "20"}]},
    {"tiers": [{"threshold": "5", "value": "6"}]}, {"tiers": list(reversed(settings()["tiers"]))},
    {"codes": ["001", "001"]}, {"codes": ["001", " 001"]}, {"codes": []}, {"codes": [1]},
    {"codes": ["Ab", "a\u200bb"]}, {"codes": ["a,b"]}, {"codes": {}}, {"scope": "ALL"},
])
def test_invalid_evidence_cannot_prove_a_difference_or_missing_code(changes):
    result = compare_promotion(standard(), settings(**changes), complete=True)
    assert result["outcome"] == "UNKNOWN"
    assert result["issues"]
    assert not result["missing_codes"]


@pytest.mark.parametrize("kind", ["AMOUNT_OFF", "QUANTITY_DISCOUNT"])
def test_no_float_rounding_or_unbounded_decimal_exponent_expansion(kind):
    expected = standard(kind=kind, tiers=[{"threshold": "2", "value": "1"}])
    for malformed in (None, 1, True, 1.0, "0", "1e1000000000", "1e-1000000000", "NaN", "Infinity", "9" * 10000):
        actual = settings(kind=kind, tiers=[{"threshold": "2", "value": malformed}])
        result = compare_promotion(expected, actual, complete=True)
        assert result["outcome"] == "UNKNOWN"
        assert result["issues"]


def test_no_pass_on_draft_echo_incomplete_or_missing_read():
    for actual, complete, reason in (
        (standard(), True, ""), (None, True, ""), ([], False, ""), ({}, False, ""),
        (settings(), 1, ""), (settings(), False, ""), (settings(), True, "优惠单位尚未核实。"),
    ):
        result = compare_promotion(standard(), actual, complete=complete, reason=reason)
        assert result["outcome"] == "UNKNOWN"
        assert result["issues"]

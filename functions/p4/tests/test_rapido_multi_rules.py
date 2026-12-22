"""Independent synthetic standards, merchant settings and brand filter counts."""

import pytest

from p4.rapido_selection import compare_live_selection
from p4.tests.test_rapido_promotion import settings


def confirmed(exclusion="LIST", excluded=("01", "X"), **changes):
    standard = {
        "name": "跨年促销", "kind": "AMOUNT_OFF", "period": "DAILY", "members": "ALL",
        "starts_at": "2026-12-31T12:01:00+08:00", "ends_at": "2027-01-01T00:00:01+08:00",
        "enabled": True, "time_limit": False, "allow_coupon": True, "allow_points": False,
        "allow_cash_coupon": False, "restore_market_price": False, "allow_red_packet": False,
        "allow_balance": False, "scope": "SELECTED", "codes": ["ab", "001", "Ab"],
        "tiers": [{"threshold": "100", "value": "10"}, {"threshold": "200", "value": "25"},
                  {"threshold": "300", "value": "45"}], **changes,
    }
    return dict(standard=standard, exclusion=exclusion, excluded_codes=list(excluded))


def brands(rapido=2, beanpole=1, sport=0, unknown=0, verified=True):
    return dict(rapido=rapido, beanpole=beanpole, sport=sport, unknown=unknown, verified=verified)


def compare(content=None, actual=None, **options):
    kwargs = dict(coverage="RAPIDO_BEANPOLE", brand_evidence=brands(), captured_at="2026-12-31T10:00:00Z")
    result = compare_live_selection(content or confirmed(), actual or settings(), **{**kwargs, **options})
    assert set(result) == {"differences", "missing_codes", "extra_codes", "excluded_selected",
                           "issues", "exclusion_check", "brand_check"}
    return result


def test_one_cent_one_second_and_one_switch_after_expiry():
    actual = settings(enabled=False, allow_coupon=False, ends_at="2027-01-01T00:00:00+08:00")
    actual["tiers"][1]["value"] = "25.01"
    result = compare(actual=actual, captured_at="2026-12-31T16:00:01Z")
    fields = {row["field"]: row["actual"] for row in result["differences"]}
    assert fields == {"第2档优惠": "满200.00元减25.01元", "结束时间": "2027-01-01 00:00:00+08:00", "使用优惠券": "关闭"}
    assert "档期内启用状态待核实" in "".join(result["issues"])
    assert "活动启用" in {row["field"] for row in compare(actual=actual)["differences"]}


def test_quantity_missing_middle_tier_and_exact_discount_change():
    content = confirmed(kind="QUANTITY_DISCOUNT", tiers=[
        {"threshold": "1", "value": "9.5"}, {"threshold": "2", "value": "8"}, {"threshold": "3", "value": "7"},
    ])
    actual = settings(kind="QUANTITY_DISCOUNT", tiers=[
        {"threshold": "1", "value": "9.50"}, {"threshold": "3", "value": "7.00000000000000001"},
    ])
    assert compare(content, actual)["differences"] == [
        {"field": "第2档优惠", "expected": "满2件打8折", "actual": "未配置"},
        {"field": "第3档优惠", "expected": "满3件打7折", "actual": "满3件打7.00000000000000001折"},
    ]


def test_same_count_replacement_is_visible_without_independent_exclusion_evidence():
    result = compare(actual=settings(codes=["01", "ab", "Ab"]))
    assert result["missing_codes"] == ["001"]
    assert result["extra_codes"] == result["excluded_selected"] == ["01"]
    assert "1 个货号应排除" in result["exclusion_check"] and "未知" in result["exclusion_check"]
    clean = compare()
    assert "未命中" in clean["exclusion_check"] and "未知" in clean["exclusion_check"]
    assert clean["issues"] == result["issues"] == ["商家排除清单未单独核验。"]


def test_explicit_exclusions_bidirectional_and_conflicting_membership():
    result = compare(excluded_codes=["X", "001"])
    assert result["differences"] == [
        {"field": "同时参加和排除", "expected": "无冲突", "actual": "001"},
        {"field": "漏排货号", "expected": "01", "actual": "未排除"},
        {"field": "多排货号", "expected": "不排除", "actual": "001"},
    ]
    assert result["issues"] and "冲突" in result["exclusion_check"]
    assert "冲突" in compare(confirmed(excluded=["001"]))["exclusion_check"]
    assert "待核实" in compare(excluded_codes=["01", "01"])["exclusion_check"]
    conflict = compare(actual=settings(codes=["01", "ab", "Ab"]), excluded_codes=["01", "X"])
    assert "冲突" in conflict["exclusion_check"] and "一致" not in conflict["exclusion_check"]
    clean = compare(excluded_codes=["X", "01"])
    assert not clean["issues"] and not clean["differences"] and "一致" in clean["exclusion_check"]


def test_unconfirmed_standard_no_exclusions_and_verified_empty_list_are_distinct():
    pending = compare(confirmed("UNKNOWN", []), excluded_codes=["01"])
    assert pending["issues"] and "未确认" in pending["exclusion_check"] and not pending["differences"]
    none = confirmed("NONE", [])
    assert "不适用" in compare(none)["exclusion_check"] and compare(none)["issues"]
    assert not compare(none, excluded_codes=[])["issues"]
    assert compare(none, excluded_codes=["01"])["differences"][0]["field"] == "多排货号"
    assert compare(excluded_codes=[])["differences"][0]["expected"] == "01、X"


def test_unconfirmed_exclusions_do_not_hide_required_codes_explicitly_excluded():
    result = compare(confirmed("UNKNOWN", []), settings(codes=["Ab", "ab"]), excluded_codes=["001", "X"],
                     brand_evidence=brands(1, 1))
    assert result["differences"] == [{"field": "应参加但已排除的货号", "expected": "参加", "actual": "001"}]
    assert result["missing_codes"] == ["001"] and "未确认" in result["exclusion_check"]


def test_all_products_has_no_selected_list_but_explicit_exclusions_still_apply():
    actual = settings(scope="ALL", codes=[])
    changed = compare(actual=actual, brand_evidence=None)
    assert changed["differences"] == [{"field": "商品范围", "expected": "指定货号", "actual": "全部商品"}]
    assert not changed["missing_codes"] and not changed["extra_codes"] and not changed["excluded_selected"]
    assert "不适用" in changed["brand_check"] and "不适用" in changed["exclusion_check"]
    assert "未知" in changed["exclusion_check"]
    content = confirmed(scope="ALL", codes=[])
    result = compare(content, actual, brand_evidence=None, excluded_codes=["X"])
    assert result["differences"] == [{"field": "漏排货号", "expected": "01", "actual": "未排除"}]
    reverse = compare(content, settings(codes=["01", "ab", "Ab"]))
    assert reverse["excluded_selected"] == ["01"] and not reverse["extra_codes"]


def test_incomplete_selection_preserves_settings_only():
    result = compare(actual=settings(codes=None, allow_coupon=False))
    assert [row["field"] for row in result["differences"]] == ["使用优惠券"]
    assert "未读全" in result["exclusion_check"] and "待核实" in result["brand_check"]
    assert result["excluded_selected"] == result["missing_codes"] == result["extra_codes"] == []


@pytest.mark.parametrize("evidence", [
    None, {"rapido_titles": 2, "beanpole_titles": 1},
    brands(verified=False), brands(verified=1), brands(rapido=True), brands(rapido=1),
    brands(rapido=4, beanpole=-1), brands(rapido=3),
])
def test_brand_evidence_must_come_from_verified_counts_covering_selected_items(evidence):
    result = compare(coverage="RAPIDO", brand_evidence=evidence, excluded_codes=["01", "X"])
    assert result["issues"] and "待核实" in result["brand_check"] and not result["differences"]


@pytest.mark.parametrize("code", ["Ab", "001", "UNKNOWN"])
def test_partial_brand_evidence_cannot_assign_another_selection_or_overlap(code):
    evidence = brands(1, 0, 1, 1, verified=False)
    evidence["matched"] = {"rapido": ["001"], "beanpole": [], "sport": [code]}
    result = compare(brand_evidence=evidence)
    assert result["issues"] and "待核实" in result["brand_check"]
    if code == "Ab":
        assert "Ab" in result["differences"][0]["actual"]
    else:
        assert not result["differences"]


def test_selected_brands_cannot_set_the_expected_scope():
    pending = compare(coverage="UNCONFIRMED", excluded_codes=["01", "X"])
    assert pending["issues"] and not pending["differences"]
    assert "未确认" in pending["brand_check"] and "BEANPOLE 1" in pending["brand_check"]
    result = compare(coverage="RAPIDO")
    assert result["differences"][0]["expected"] == "RAPIDO" and "1 个超出范围" in result["brand_check"]
    assert not compare(brand_evidence=brands(rapido=3, beanpole=0))["differences"]


def test_sport_and_unknown_are_separate_even_for_joint_coverage():
    result = compare(brand_evidence=brands(1, 0, 1, 1), excluded_codes=["01", "X"])
    difference, = result["differences"]
    assert difference["field"] == "参加品牌" and "BEANPOLE 0" in difference["actual"]
    assert "SPORT 1" in difference["actual"] and "1 个超出范围" in result["brand_check"]
    assert "品牌未知 1" in result["brand_check"] and result["issues"]

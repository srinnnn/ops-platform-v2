"""Compare one verified RAPIDO standard against an independent merchant read."""

import re
from datetime import datetime
from decimal import Decimal
from typing import NamedTuple
from unicodedata import category


_SWITCHES = {
    "enabled": "活动启用", "time_limit": "每天限时", "allow_coupon": "使用优惠券",
    "allow_points": "使用积分", "allow_cash_coupon": "使用现金券",
    "restore_market_price": "按商品原价计算", "allow_red_packet": "使用红包", "allow_balance": "使用余额",
}
_OPTIONS = {
    "kind": ("优惠类型", {"AMOUNT_OFF": "满减", "QUANTITY_DISCOUNT": "满件折"}),
    "scope": ("商品范围", {"ALL": "全部商品", "SELECTED": "指定货号"}),
    "period": ("生效周期", {"DAILY": "每天"}),
    "members": ("参与会员", {"ALL": "全体会员", "PARTIAL": "部分会员"}),
}
_TIMES = {"starts_at": "开始时间", "ends_at": "结束时间"}
_AMOUNT = re.compile(r"[0-9]{1,12}(?:\.[0-9]{1,2})?")
_COUNT = re.compile(r"[0-9]+")
_DISCOUNT = re.compile(r"[0-9]+(?:\.[0-9]+)?")
_BEIJING_SECOND = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\+08:00")
_BUSINESS_FIELDS = {*_SWITCHES, *_OPTIONS, *_TIMES, "name", "tiers", "codes"}


def _text(value):
    return (isinstance(value, str) and value.strip()
            and not any(category(c) in ("Cc", "Cf", "Cs", "Zl", "Zp") for c in value))


def _time(value):
    if not isinstance(value, str) or not _BEIJING_SECOND.fullmatch(value):
        return None
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        return None


def _fields(data, source, issues):
    fields = {}
    name = data.get("name")
    fields["活动名称"] = name if _text(name) and len(name) <= 160 and name == name.strip() else None
    for key, label in _SWITCHES.items():
        value = data.get(key)
        fields[label] = ("开启" if value else "关闭") if isinstance(value, bool) else None
    for key, (label, options) in _OPTIONS.items():
        value = data.get(key)
        fields[label] = options.get(value) if isinstance(value, str) else None
    for key, label in _TIMES.items():
        time = _time(data.get(key))
        fields[label] = time.isoformat(" ", timespec="seconds") if time else None
    if fields["开始时间"] and fields["结束时间"] and fields["开始时间"] >= fields["结束时间"]:
        issues.append(f"{source}的结束时间未晚于开始时间，请核实活动档期。")
    for label, value in fields.items():
        if value is None:
            issues.append(f"{source}的{label}缺失或无法识别，请核实。")
    return fields


def _positive(value, pattern):
    # Check the fixed-point representation before Decimal can expand an exponent.
    if isinstance(value, str) and pattern.fullmatch(value):
        number = Decimal(value)
        if number > 0:
            return number
    return None


class _Tier(NamedTuple):
    threshold: Decimal | None
    value: Decimal | None
    detail: str


def _tiers(data, source, issues):
    rows, kind = data.get("tiers"), data.get("kind")
    if not isinstance(rows, list) or not rows:
        issues.append(f"{source}缺少优惠阶梯，请核实。")
        return []
    if not isinstance(kind, str) or kind not in _OPTIONS["kind"][1]:
        return []
    amount = kind == "AMOUNT_OFF"
    result = []
    previous = 0
    for index, row in enumerate(rows, 1):
        if not isinstance(row, dict):
            row = {}
        threshold = _positive(row.get("threshold"), _AMOUNT if amount else _COUNT)
        value = _positive(row.get("value"), _AMOUNT if amount else _DISCOUNT)
        limit = threshold if amount else 10
        if limit is not None and value is not None and value > limit:
            value = None
        if threshold is None or value is None or row.keys() - {"threshold", "value"}:
            issues.append(f"{source}第{index}档的门槛或优惠信息不完整或异常，请核实。")
        condition, benefit = "门槛待核实，", "优惠待核实"
        if threshold is not None:
            if threshold <= previous:
                issues.append(f"{source}第{index}档的门槛未逐档递增，请核实。")
            previous = threshold
            condition = f"满{threshold:.2f}元" if amount else f"满{threshold:f}件"
        if value is not None:
            benefit = f"减{value:.2f}元" if amount else f"打{value:f}折"
        result.append(_Tier(threshold, value, condition + benefit))
    return result


def _compare_tiers(standard, actual, complete, differences, issues):
    expected = _tiers(standard, "确认标准", issues)
    observed = _tiers(actual, "读回配置", issues)
    if not expected or not observed:
        return
    same_kind = standard["kind"] == actual["kind"]
    if len(expected) == len(observed):
        for index, (left, right) in enumerate(zip(expected, observed), 1):
            if any(a is not None and b is not None and (not same_kind or a != b) for a, b in zip(left[:2], right[:2])):
                differences.append({"field": f"第{index}档优惠", "expected": left.detail, "actual": right.detail})
        return

    # Align by threshold so that one missing middle tier doesn't shift every later tier.
    by_threshold = {row.threshold: row for row in observed if row.threshold is not None}
    can_confirm_missing = complete and len(by_threshold) == len(observed)
    for index, row in enumerate(expected, 1):
        if row.threshold is None:
            continue
        match = by_threshold.pop(row.threshold, None) if same_kind else None
        if match and row.value is not None and match.value is not None and row.value != match.value:
            differences.append({"field": f"第{index}档优惠", "expected": row.detail, "actual": match.detail})
        elif not match and can_confirm_missing:
            differences.append({"field": f"第{index}档优惠", "expected": row.detail, "actual": "未配置"})
    if all(row.threshold is not None for row in expected):
        for row in by_threshold.values():
            differences.append({"field": "多出的优惠档位", "expected": "未配置", "actual": row.detail})


def _codes(data, source, issues):
    raw = data.get("codes")
    seen = set()
    if not isinstance(raw, list) or (data.get("scope") == "ALL" and raw):
        issues.append(f"{source}的货号清单缺失或与商品范围不符，请核实。")
        return seen, False
    valid = True
    for item in raw:
        if not _text(item):
            valid = False
            continue
        code = item.strip()
        if code in seen or any(c.isspace() or c in ",，、;；|｜" for c in code):
            valid = False
            continue
        seen.add(code)
    if data.get("scope") == "SELECTED" and not seen:
        issues.append(f"{source}缺少指定货号，请核实商品清单。")
        valid = False
    elif not valid:
        issues.append(f"{source}存在重复、空白或无效的货号，请核实商品清单。")
    return seen, valid


def compare_promotion(standard, actual, *, complete: bool, reason=""):
    """The caller verifies version, identity and digest before supplying business fields."""
    issues, differences = [], []
    if complete is not True or reason:
        issues.append(reason if _text(reason) else "活动配置尚未读全，请补齐后再复查。")
    if not isinstance(standard, dict) or not standard or not isinstance(actual, dict) or not actual:
        if not issues:
            issues.append("缺少可核对的确认标准或活动配置，请核实后再复查。")
        return {"outcome": "UNKNOWN", "differences": [], "missing_codes": [], "extra_codes": [], "issues": issues}

    if actual.keys() - _BUSINESS_FIELDS:
        issues.append("读回的活动配置包含未识别的字段，请核实来源。")
    expected = _fields(standard, "确认标准", issues)
    observed = _fields(actual, "读回配置", issues)
    for label, value in expected.items():
        if value is not None and observed[label] is not None and value != observed[label]:
            differences.append({"field": label, "expected": value, "actual": observed[label]})
    fully_read = complete is True and not reason
    _compare_tiers(standard, actual, fully_read, differences, issues)

    wanted, standard_valid = _codes(standard, "确认标准", issues)
    found, actual_valid = _codes(actual, "读回配置", issues)
    missing, extra = [], []
    if standard_valid and standard.get("scope") == actual.get("scope") == "SELECTED":
        extra = sorted(found - wanted)
        if fully_read and actual_valid:
            missing = sorted(wanted - found)
    outcome = "FAIL" if differences or missing or extra else "PASS"
    return {"outcome": "UNKNOWN" if issues else outcome, "differences": differences,
            "missing_codes": missing, "extra_codes": extra, "issues": issues}

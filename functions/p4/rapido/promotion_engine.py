"""Compare one verified RAPIDO standard against an independent merchant read."""

import re
from datetime import datetime
from decimal import Decimal
from typing import NamedTuple
from unicodedata import category
import json

from .domain import MERCHANT_SUBJECT
from ._promotion_standard import (
    checked_standard, preview_manual_standard, read_standard_file, standard_template, valid_registration,
)

__all__ = [
    "checked_standard", "preview_manual_standard", "read_standard_file", "standard_template",
    "valid_registration", "brand_counts", "inspect_promotion_capture", "compare_promotion_live",
]


_SWITCHES = {
    "enabled": "活动启用", "time_limit": "每天限时", "allow_coupon": "使用优惠券",
    "allow_points": "使用积分", "allow_cash_coupon": "使用现金券",
    "restore_market_price": "按商品原价计算", "allow_red_packet": "使用红包", "allow_balance": "使用余额",
}
_LABEL_OPTIONS = {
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
_BUSINESS_FIELDS = {*_SWITCHES, *_LABEL_OPTIONS, *_TIMES, "name", "tiers", "codes"}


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
    for key, (label, options) in _LABEL_OPTIONS.items():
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
    if not isinstance(kind, str) or kind not in _LABEL_OPTIONS["kind"][1]:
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


_ID = re.compile(r"[1-9][0-9]*")
_CONDITION = re.compile(r"condition_number\[([1-9][0-9]*)\]")
_GIFT = re.compile(r"(gift_type|gift_val)\[([1-9][0-9]*)\]\[([1-9][0-9]*)\]\[([68])\]")
_KINDS = {"AMOUNT_OFF": ("1", "8"), "QUANTITY_DISCOUNT": ("2", "6")}
_OPTIONS = {
    "is_enable": "enabled",
    "is_limit": "time_limit",
    "is_allow_coupon": "allow_coupon",
    " is_allow_point": "allow_points",  # The merchant field starts with one ASCII space.
    "is_allow_cashcoupon": "allow_cash_coupon",
    "restore_market_price": "restore_market_price",
    "is_allow_redpack": "allow_red_packet",
    "is_allow_balance": "allow_balance",
}
_SOP = {
    "活动启用": "开启", "生效周期": "每天", "每天限时": "关闭", "参与会员": "全体会员",
    "使用优惠券": "开启", "使用积分": "关闭", "使用现金券": "关闭",
    "按商品原价计算": "关闭", "使用红包": "关闭", "使用余额": "关闭",
}
_SCOPE_ERROR = "商家主体或指定活动未核实。"
_FORM_ERROR = "活动字段缺失、重复或无法识别。"
_TIER_ERROR = "优惠档位、门槛或优惠值未核实。"
_GOODS_ERROR = "已选商品编号缺失、重复或不一致。"
_ROWS_ERROR = "商品查询失败或未读全，请核对参与范围。"


class CaptureError(ValueError):
    """Fixed messages only. Never echo the merchant response."""


def _require(ok, message=_FORM_ERROR):
    if not ok:
        raise CaptureError(message)


def _shape(obj, keys, message=_FORM_ERROR):
    _require(isinstance(obj, dict) and obj.keys() == keys, message)


def _controls(form):
    _shape(form, {"subject", "fields"})
    _require(form["subject"] == MERCHANT_SUBJECT, _SCOPE_ERROR)
    _require(isinstance(form["fields"], list))
    singles = {}
    groups = {"user_rank[]": {}, "is_all_goods": {}}
    for item in form["fields"]:
        _shape(item, {"name", "value", "checked"})
        name, value, checked = item["name"], item["value"], item["checked"]
        _require(isinstance(name, str) and isinstance(value, str))
        if name in groups:
            _require(type(checked) is bool and value not in groups[name])
            groups[name][value] = checked
        else:
            _require(name not in singles and (checked is None or type(checked) is bool))
            singles[name] = (value, checked)
    ranks = groups["user_rank[]"]
    _require(any(ranks.values()) and all(_ID.fullmatch(key) for key in ranks), "参与会员未核实。")
    goods = groups["is_all_goods"]
    _require(goods.keys() == {"0", "1"} and goods["0"] != goods["1"], "参与商品范围未核实。")
    return singles, "ALL" if all(ranks.values()) else "PARTIAL", "ALL" if goods["1"] else "SELECTED"


def _read_tiers(controls, kind):
    # Only the checked gift and its corresponding value are included in the capture.
    thresholds, gifts, values = {}, {}, {}
    for name, (value, checked) in controls.items():
        condition = _CONDITION.fullmatch(name)
        if condition:
            _require(checked is None, _TIER_ERROR)
            thresholds[condition[1]] = value
            continue
        gift = _GIFT.fullmatch(name)
        _require(gift and gift[4] == _KINDS[kind][1], _TIER_ERROR)
        field, gift_id, tier, option = gift.groups()
        if field == "gift_type":
            _require(checked is True and value == option and tier not in gifts, _TIER_ERROR)
            gifts[tier] = gift_id
        else:
            _require(checked is None and tier not in values, _TIER_ERROR)
            values[tier] = (gift_id, value)
    _require(0 < len(thresholds) <= 100 and thresholds.keys() == gifts.keys() == values.keys(), _TIER_ERROR)
    _require(all(gifts[key] == values[key][0] for key in thresholds), _TIER_ERROR)
    # The condition controls preserve merchant order. IDs are not ordinal positions.
    rows = [{"threshold": threshold, "value": values[key][1]} for key, threshold in thresholds.items()]
    issues = []
    _tiers({"tiers": rows, "kind": kind}, "读回配置", issues)
    _require(not issues, _TIER_ERROR)
    return rows


def _goods_ids(raw):
    def unique_pairs(pairs):
        ids = dict(pairs)
        _require(len(ids) == len(pairs) and all(_ID.fullmatch(k) and k == v for k, v in pairs), _GOODS_ERROR)
        return ids

    _require(isinstance(raw, str), _GOODS_ERROR)
    try:
        ids = json.loads(raw, object_pairs_hook=unique_pairs)
    except (ValueError, RecursionError):
        raise CaptureError(_GOODS_ERROR) from None
    _require(isinstance(ids, dict), _GOODS_ERROR)
    return ids.keys()


def _selection(scope, raw_ids, selection):
    if scope == "ALL":
        _require(raw_ids in ("", "{}") and selection is None, _GOODS_ERROR)
        return [], 0, 0
    selected = _goods_ids(raw_ids)
    _shape(selection, {"error", "count", "goods_obj", "rows", "rapido_titles", "beanpole_titles"}, _ROWS_ERROR)
    count, rows = selection["count"], selection["rows"]
    _require(type(selection["error"]) is int and selection["error"] == 0, _ROWS_ERROR)
    _require(type(count) is int and isinstance(rows, list) and 0 < count == len(selected) == len(rows), _ROWS_ERROR)
    _require(_goods_ids(selection["goods_obj"]) == selected, _GOODS_ERROR)
    rapido, beanpole = selection["rapido_titles"], selection["beanpole_titles"]
    _require(all(type(n) is int and 0 <= n <= count for n in (rapido, beanpole)), _ROWS_ERROR)
    products = {}
    for row in rows:
        _shape(row, {"id", "code", "checked"}, _ROWS_ERROR)
        key = row["id"]
        _require(row["checked"] is True and isinstance(key, str) and key in selected and key not in products,
                 _GOODS_ERROR)
        products[key] = row["code"]
    issues = []
    codes, valid = _codes({"codes": list(products.values()), "scope": scope}, "读回配置", issues)
    _require(valid and len(codes) == count, "商品货号缺失、重复或无法唯一对应。")
    return sorted(codes), rapido, beanpole


def inspect_promotion_capture(scope, packet):
    _require(valid_registration(scope), _SCOPE_ERROR)
    _shape(packet, {"before", "after", "selection"})
    before, after = packet["before"], packet["after"]
    controls, members, goods = _controls(before)
    _controls(after)  # Reject numeric 0/1 even when Python considers them equal to False/True.
    _require(before == after, "两次读取的活动配置不同，请重新核对。")
    fixed = {
        "act": "update", "rule_type": "0", "condition_type": _KINDS[scope["kind"]][0],
        "rule_id": scope["rule_id"], "rule_name": scope["name"],
        "start_time": scope["starts_at"], "end_time": scope["ends_at"],
        "time_type": "0", "limit_weekdays": "[]", "limit_days": "[]",
    }
    for key, expected in fixed.items():
        _require(controls.pop(key, None) == (expected, None), _SCOPE_ERROR)
    for key in ("valid_start_time", "valid_end_time", "goods_ids"):
        _require(key in controls and controls[key][1] is None)
    # Unrestricted daily schedules may retain old times. The checkbox is authoritative.
    start, end = (controls.pop(key)[0] for key in ("valid_start_time", "valid_end_time"))
    raw_ids, _ = controls.pop("goods_ids")
    actual = {"name": scope["name"], "kind": scope["kind"], "period": "DAILY", "members": members, "scope": goods}
    for key in ("starts_at", "ends_at"):
        _require(scope[key][10:11] == " ", _SCOPE_ERROR)
        actual[key] = scope[key].replace(" ", "T") + "+08:00"
    for key, flag in _OPTIONS.items():
        value, checked = controls.pop(key, (None, None))
        _require(value == ("on" if key == "is_enable" else "1") and type(checked) is bool)
        actual[flag] = checked
    if actual["time_limit"]:
        _require(all(re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9])?", t)
                     for t in (start, end)) and len(start) == len(end) and start < end,
                 "每天限时已开启，但时段无法核实。")
    issues = []
    labels = _fields(actual, "读回配置", issues)
    _require(not issues, _SCOPE_ERROR)
    actual["tiers"] = _read_tiers(controls, actual["kind"])
    actual["codes"], rapido, beanpole = _selection(goods, raw_ids, packet["selection"])
    checks = [
        {"label": label, "expected": expected, "actual": labels[label], "matched": labels[label] == expected}
        for label, expected in _SOP.items()
    ]
    count = len(actual["codes"])
    return {
        "actual": actual,
        **scope, "tiers": actual["tiers"], "scope": actual["scope"], "selected_count": count,
        "unique_codes": count, "rapido_titles": rapido, "beanpole_titles": beanpole,
        "checks": checks, "outcome": "UNKNOWN",
    }


def brand_counts(selection, evidence):
    if not selection or not isinstance(evidence, dict):
        return None
    try:
        filters = evidence["filters"]
        if (not isinstance(filters, list) or len(filters) != 3 or filters[0] != "190" or len(set(filters)) != 3 or
                not all(isinstance(x, str) and x.isascii() and x.isdigit() and int(x) > 0 for x in filters)):
            return None
        rows = {r["id"]: r["code"] for r in selection["rows"]}
        stats = evidence["stats"]
        if (not isinstance(stats, list) or len(rows) != selection["count"] or len(stats) != 4
                or not all(isinstance(v, str) and v.strip() for v in rows.values())):
            return None
        counts = []
        sampled = set()
        for idx, (item, expected) in enumerate(zip(stats, ["0", *filters])):
            count = item["count"]
            sample = item["sample"]
            if (not isinstance(sample, list) or item["brand"] != expected or type(count) is not int or not 0 <= count <= len(rows)
                    or len(sample) != min(15, count)):
                return None
            ids = {r["id"] for r in sample}
            if len(ids) != len(sample) or any(rows[r["id"]] != r["code"] for r in sample):
                return None
            if idx:
                if ids & sampled:
                    return None
                sampled.update(ids)
            counts.append(count)
        total, rapido, beanpole, sport = counts
        unknown = total - sum(counts[1:])
        if total != len(rows) or unknown < 0:
            return None
        # The full count comes from a filtered catalog search. Beyond its returned
        # page that is an aggregate, not proof of each individual assignment.
        matched = {name: [row["code"].strip() for row in group["sample"]]
                   for name, group in zip(("rapido", "beanpole", "sport"), stats[1:])}
        return dict(rapido=rapido, beanpole=beanpole, sport=sport, unknown=unknown,
                    verified=unknown == 0 and sampled == rows.keys(), matched=matched)
    except (KeyError, IndexError, ValueError, TypeError):
        return None


def _compare_settings(content, actual, captured_at):
    standard = content["standard"]
    result = compare_promotion(standard, actual, complete=True)
    # A partial comparison has no whole-promotion verdict.
    del result["outcome"]
    # A stopped activity after expiry does not establish its state during the promotion.
    try:
        captured = datetime.fromisoformat(captured_at.replace("Z", "+00:00")) if isinstance(captured_at, str) else None
    except ValueError:
        captured = None
    end = _time(actual.get("ends_at"))
    if not captured or not captured.tzinfo:
        result["issues"].append("采集时间无法核实，请重新获取活动设置。")
    elif actual.get("enabled") is False and end and captured > end:
        result["differences"] = [d for d in result["differences"] if d["field"] != "活动启用"]
        result["issues"].append("采集时活动已结束且关闭，档期内启用状态待核实。")
    if content.get("exclusion") == "UNKNOWN":
        result["issues"].append("标准文件尚未确认排除范围。")
    if actual.get("scope") != standard.get("scope"):
        result["issues"].append("商品范围不同，无法逐个判断应参加而未参加的货号。")
    return result


def _exclusions(content, all_goods, selected, excluded_codes, result):
    # Not appearing among selected items does not prove explicit exclusion.
    issues, differences = result["issues"], result["differences"]
    status = content.get("exclusion")
    wanted, valid = _codes({"codes": content.get("excluded_codes")}, "标准排除清单", issues)
    result["excluded_selected"] = []
    if not valid or status not in ("LIST", "NONE", "UNKNOWN") or bool(wanted) != (status == "LIST"):
        issues.append("标准的排除情况与清单不符，请核实标准文件。")
        return "标准排除清单待核实。"
    required = content["standard"].get("codes") or []
    if wanted.intersection(required):
        issues.append("标准中同一货号同时列为参加和排除，请核实标准文件。")
        return "标准的参加和排除货号冲突。"

    if status == "UNKNOWN":
        check = "标准排除范围未确认。"
    elif status == "NONE":
        check = "标准无排除，已选货号的排除检查不适用。"
    elif all_goods:
        check = "全部商品不适用已选货号的排除检查。"
    elif selected is None:
        check = "已选商品未读全，无法核对标准排除货号。"
    else:
        hits = sorted(wanted & selected)
        result["excluded_selected"] = hits
        check = f"已选商品中有 {len(hits)} 个货号应排除。" if hits else "已选商品未命中标准排除货号。"

    if excluded_codes is None:
        issues.append("商家排除清单未单独核验。")
        return check + "商家排除清单未知。"
    observed, valid = _codes({"codes": excluded_codes}, "商家排除清单", issues)
    if not valid:
        return check + "商家排除清单待核实。"
    conflict = observed.intersection(selected or ())
    if conflict:
        differences.append({"field": "同时参加和排除", "expected": "无冲突", "actual": "、".join(sorted(conflict))})
        issues.append("商家参加和排除清单存在冲突，请核实这些货号的实际参与情况。")
        check += f"商家清单中有 {len(conflict)} 个货号冲突。"
    if status == "UNKNOWN":
        # Even an unfinished exclusion list cannot override explicitly required products.
        blocked = observed.intersection(required)
        if blocked:
            differences.append({"field": "应参加但已排除的货号", "expected": "参加", "actual": "、".join(sorted(blocked))})
            return check + f"商家排除 {len(observed)} 个货号，其中 {len(blocked)} 个应参加。"
        return check + f"商家排除 {len(observed)} 个货号。"
    missing, extra = wanted - observed, observed - wanted
    if missing:
        differences.append({"field": "漏排货号", "expected": "、".join(sorted(missing)), "actual": "未排除"})
    if extra:
        differences.append({"field": "多排货号", "expected": "不排除", "actual": "、".join(sorted(extra))})
    if missing or extra:
        return check + f"商家少排除 {len(missing)} 个，多排除 {len(extra)} 个。"
    if conflict:
        return check
    return check + f"商家排除清单与标准一致，共 {len(observed)} 个货号。"


def _matches_selection(evidence, selected):
    if "matched" not in evidence:
        return True  # Counts alone cannot identify individual outliers.
    matched = evidence["matched"]
    if not isinstance(matched, dict) or set(matched) != {"rapido", "beanpole", "sport"}:
        return False
    seen = set()
    for key, codes in matched.items():
        if not isinstance(codes, list) or len(codes) > evidence[key]:
            return False
        for code in codes:
            if not isinstance(code, str) or code not in selected or code in seen:
                return False
            seen.add(code)
    return evidence["verified"] == (seen == selected)


def _brands(coverage, evidence, all_goods, selected, result):
    issues = result["issues"]
    expected = {"RAPIDO": "RAPIDO", "RAPIDO_BEANPOLE": "RAPIDO 和 BEANPOLE"}.get(coverage)
    if not expected:
        issues.append("本场应参加的品牌范围尚未独立确认。")
    scope = f"应参加品牌为 {expected}。" if expected else "应参加品牌未确认。"
    if all_goods:
        issues.append("全部商品的实际品牌范围待核实。")
        return scope + "全部商品不适用已选商品的品牌筛查。"
    keys = ("rapido", "beanpole", "sport", "unknown")
    if (selected is None or not isinstance(evidence, dict) or type(evidence.get("verified")) is not bool
            or not all(type(evidence.get(key)) is int and evidence[key] >= 0 for key in keys)
            or sum(evidence[key] for key in keys) != len(selected) or not _matches_selection(evidence, selected)):
        issues.append("已选商品的品牌筛选结果缺失或与商品清单不符，请重新核实。")
        return scope + "已选商品的品牌待核实。"

    rapido, beanpole, sport, unknown = (evidence[key] for key in keys)
    summary = f"RAPIDO {rapido} 个，BEANPOLE {beanpole} 个，BEANPOLE SPORT {sport} 个，品牌未知 {unknown} 个"
    matched = evidence.get("matched", {})
    if not evidence["verified"]:
        pending = len(selected) - sum(map(len, matched.values()))
        issues.append(f"有 {pending} 个已选商品的品牌待核实。")
        summary = "筛选汇总为 " + summary + f"。其中 {pending} 个货号的品牌待核实"
    elif unknown:
        issues.append(f"有 {unknown} 个已选商品的品牌待核实。")
    groups = [("sport", "BEANPOLE SPORT")]
    if coverage == "RAPIDO":
        groups.append(("beanpole", "BEANPOLE"))
    outside = sum(evidence[key] if evidence["verified"] else len(matched.get(key, [])) for key, _ in groups)
    if expected and outside:
        detail = [name + " " + "、".join(sorted(matched[key])) for key, name in groups if matched.get(key)]
        actual = summary + ("。已核实超出范围的货号为 " + "，".join(detail) if detail else "")
        result["differences"].append({"field": "参加品牌", "expected": expected, "actual": actual})
        return scope + summary + f"。已核实 {outside} 个超出范围。"
    return scope + summary + "。"


def compare_promotion_live(content, actual, captured_at, *, coverage, brand_evidence, excluded_codes=None):
    """Compare an independently confirmed version with a fresh, activity-bound read."""
    result = _compare_settings(content, actual, captured_at)
    all_goods = actual.get("scope") == "ALL"
    selected, valid = _codes(actual, "读回配置", [])
    if actual.get("scope") != "SELECTED" or not valid:
        selected = None
    result["exclusion_check"] = _exclusions(content, all_goods, selected, excluded_codes, result)
    result["brand_check"] = _brands(coverage, brand_evidence, all_goods, selected, result)
    failed = any(result[key] for key in ("differences", "missing_codes", "extra_codes", "excluded_selected"))
    result["outcome"] = "FAIL" if failed else "UNKNOWN" if result["issues"] else "PASS"
    return result

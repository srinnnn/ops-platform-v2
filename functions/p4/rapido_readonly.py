"""Validate RAPIDO read-only observations in P4. No transport, storage or write path."""

import json
import re

from . import rapido_promotion as promotion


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
    _require(form["subject"] == "三星法绅", _SCOPE_ERROR)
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


def _tiers(controls, kind):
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
    _require(thresholds and thresholds.keys() == gifts.keys() == values.keys(), _TIER_ERROR)
    _require(all(gifts[key] == values[key][0] for key in thresholds), _TIER_ERROR)
    # The condition controls preserve merchant order. IDs are not ordinal positions.
    rows = [{"threshold": threshold, "value": values[key][1]} for key, threshold in thresholds.items()]
    issues = []
    promotion._tiers({"tiers": rows, "kind": kind}, "读回配置", issues)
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
    codes, valid = promotion._codes({"codes": list(products.values()), "scope": scope}, "读回配置", issues)
    _require(valid and len(codes) == count, "商品货号缺失、重复或无法唯一对应。")
    return sorted(codes), rapido, beanpole


def _read(scope, packet, *, selection_errors=None):
    _shape(scope, {"rule_id", "name", "starts_at", "ends_at", "kind"}, _SCOPE_ERROR)
    _require(all(isinstance(v, str) for v in scope.values()) and _ID.fullmatch(scope["rule_id"])
             and scope["kind"] in _KINDS, _SCOPE_ERROR)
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
    labels = promotion._fields(actual, "读回配置", issues)
    _require(not issues, _SCOPE_ERROR)
    actual["tiers"] = _tiers(controls, actual["kind"])
    try:
        actual["codes"], rapido, beanpole = _selection(goods, raw_ids, packet["selection"])
    except CaptureError as exc:
        if selection_errors is None or goods != "SELECTED" or packet["selection"] is None:
            raise
        selection_errors.append(str(exc))
        actual["codes"] = rapido = beanpole = None
    return actual, labels, rapido, beanpole


def inspect_capture(scope, packet, *, allow_partial=False):
    """Only report facts for a caller-bound target. SOP checks cannot confirm a promotion."""
    errors = [] if allow_partial else None
    actual, labels, rapido, beanpole = _read(scope, packet, selection_errors=errors)
    checks = [
        {"label": label, "expected": expected, "actual": labels[label], "matched": labels[label] == expected}
        for label, expected in _SOP.items()
    ]
    count = None if errors else len(actual["codes"])
    return {
        **({"selection_issue": errors[0]} if errors else {}),
        **scope, "tiers": actual["tiers"], "scope": actual["scope"], "selected_count": count,
        "unique_codes": count, "rapido_titles": rapido, "beanpole_titles": beanpole,
        "checks": checks, "outcome": "UNKNOWN",
    }

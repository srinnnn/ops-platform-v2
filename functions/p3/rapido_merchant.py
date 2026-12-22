"""RAPIDO regular-promotion form conversion only. No transport or persistence."""

import json
import re

from .rapido_preview import REQUEST_FIELDS, rapido_preview
from .validation import PreviewError


BRAND = "842552234f8c9496f6c55ba2359ae221"
POSITIVE_ID = re.compile(r"[1-9][0-9]*")
OPTIONS = {
    "is_allow_coupon": "allow_coupon",
    " is_allow_point": "allow_points",  # The form name starts with an ASCII space.
    "is_allow_cashcoupon": "allow_cash_coupon",
    "restore_market_price": "restore_market_price",
    "is_allow_redpack": "allow_red_packet",
    "is_allow_balance": "allow_balance",
}
BASE = {
    "act": "update", "rule_type": "0", "rule_nick_name": "", "activity_name": "", "remark": "", "rule_remark": "",
    "time_type": "0", "valid_start_time": "", "valid_end_time": "", "limit_weekdays": "[]", "limit_days": "[]",
}
DYNAMIC = re.compile(r"(condition_number|gift_type|gift_val)\[0\]\[([1-9][0-9]*)\](.*)")


def _rule_id(value):
    if not isinstance(value, str) or (value != "0" and not POSITIVE_ID.fullmatch(value)):
        raise PreviewError("INVALID_RULE_ID", "rule_id")
    return value


def _rank_ids(values):
    if (not isinstance(values, list) or not values
            or any(not isinstance(v, str) or not POSITIVE_ID.fullmatch(v) for v in values)
            or len(set(values)) != len(values)):
        raise PreviewError("INVALID_RANKS", "user_rank[]")
    return set(values)


def _check_name(name):
    # Browser maxlength counts UTF-16 code units, including both halves of a non-BMP character.
    if len(name.encode("utf-16-le")) > 40:
        raise PreviewError("RULE_NAME_TOO_LONG", "name")


def _goods_ids(codes, goods):
    if not isinstance(goods, dict) or set(goods) != set(codes):
        raise PreviewError("GOODS_SCOPE_MISMATCH", "codes")
    ids = {}
    for index, code in enumerate(codes):
        matches = goods[code]
        if (not isinstance(matches, list) or len(matches) != 1 or not isinstance(matches[0], str)
                or not POSITIVE_ID.fullmatch(matches[0]) or matches[0] in ids):
            raise PreviewError("INVALID_GOODS_MAPPING", f"codes[{index}]")
        ids[matches[0]] = matches[0]
    return json.dumps(ids, separators=(",", ":")) if ids else ""


def build_forms(standard, *, ranks, goods, rule_id="0"):
    """Prepare the validation and update bodies for one normalized P3 draft."""
    if not isinstance(standard, dict):
        raise PreviewError("INVALID_STANDARD", "standard")
    expected = rapido_preview({k: standard.get(k) for k in REQUEST_FIELDS}, BRAND)["standard"]
    if standard != expected or any(type(standard[k]) is not type(v) for k, v in expected.items()):
        raise PreviewError("INVALID_STANDARD", "standard")
    _check_name(standard["name"])
    _rank_ids(ranks)
    goods_ids = _goods_ids(standard["codes"], goods)
    common = {
        "rule_id": _rule_id(rule_id),
        "start_time": standard["starts_at"][:19].replace("T", " "),
        "end_time": standard["ends_at"][:19].replace("T", " "),
        "is_all_goods": "1" if standard["scope"] == "ALL" else "0",
    }
    validate = {**common, "avlid_begin_time": "", "avlid_end_time": "", "goods_ids_str": goods_ids}
    condition, gift = ("1", "8") if standard["kind"] == "AMOUNT_OFF" else ("2", "6")
    update = {
        **BASE, **common, "condition_type": condition, "rule_name": standard["name"],
        "is_enable": "on", "user_rank[]": list(ranks), "goods_ids": goods_ids,
        **{key: "1" for key, flag in OPTIONS.items() if standard[flag]},
    }
    for index, row in enumerate(standard["tiers"], 1):
        update[f"condition_number[0][{index}]"] = row["threshold"]
        update[f"gift_type[0][{index}][{gift}]"] = gift
        update[f"gift_val[0][{index}][{gift}][0]"] = row["value"]
    return {"validate": validate, "update": update}


def _goods_object(pairs):
    ids = dict(pairs)
    if len(ids) != len(pairs) or any(not POSITIVE_ID.fullmatch(k) or k != v for k, v in pairs):
        raise ValueError("Invalid or duplicate goods ID")
    return ids


def _product_codes(raw, scope, products, complete):
    try:
        ids = json.loads(raw, object_pairs_hook=_goods_object) if raw else {}
    except (ValueError, RecursionError) as exc:
        raise PreviewError("INVALID_GOODS_IDS", "goods_ids") from exc
    if (not isinstance(ids, dict) or bool(ids) != (scope == "SELECTED")
            or not isinstance(products, dict) or not products.keys() <= ids.keys()
            or (complete and products.keys() != ids.keys())):
        raise PreviewError("GOODS_SCOPE_MISMATCH", "goods_ids")
    return [products[item] for item in ids if item in products]


def _read_tiers(dynamic, gift):
    rows = {}
    for key, value in dynamic.items():
        match = DYNAMIC.fullmatch(key)
        if not match:
            raise PreviewError("UNSUPPORTED_MERCHANT_FIELD", "fields")
        field, index, suffix = match.groups()
        row = rows.setdefault(index, {})
        if field == "condition_number" and not suffix:
            row["threshold"] = value
        elif field == "gift_type" and suffix == f"[{gift}]" and value == gift:
            row["checked"] = True
        elif field == "gift_val" and suffix == f"[{gift}][0]":
            row["value"] = value
        elif field == "gift_val" and re.fullmatch(r"\[[0-9]+\]\[[0-9]+\]", suffix) and not suffix.startswith(f"[{gift}]"):
            # Inactive gift controls may still contain the previous input.
            continue
        else:
            raise PreviewError("UNSUPPORTED_MERCHANT_GIFT", "tiers")
    tiers = []
    for index in sorted(rows, key=lambda i: (len(i), i)):
        row = rows[index]
        if not row.pop("checked", False) or set(row) != {"threshold", "value"}:
            raise PreviewError("INCOMPLETE_MERCHANT_TIER", "tiers")
        tiers.append(row)
    return tiers


def _checked(fields, key, checked="1"):
    if key not in fields:
        return False
    if fields[key] != checked:
        raise PreviewError("INVALID_MERCHANT_OPTION", key)
    return True


def _time(value, field):
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}", value):
        raise PreviewError("INVALID_TIMESTAMP", field)
    return value.replace(" ", "T") + "+08:00"


def parse_fields(fields, *, ranks, products, complete=True):
    """Read one complete merchant form independently of any expected version."""
    required = BASE.keys() | {
        "rule_id", "condition_type", "rule_name", "start_time", "end_time", "is_all_goods", "user_rank[]",
    }
    if (not isinstance(fields, dict) or not required.issubset(fields)
            or any(not isinstance(k, str) or (k != "user_rank[]" and not isinstance(v, str))
                   for k, v in fields.items())):
        raise PreviewError("INCOMPLETE_MERCHANT_FORM", "fields")
    _rule_id(fields["rule_id"])
    if (fields["act"] != "update" or fields["rule_type"] != "0" or fields["time_type"] != "0"
            or fields["limit_weekdays"] != "[]" or fields["limit_days"] != "[]"
            or fields["condition_type"] not in ("1", "2") or fields["is_all_goods"] not in ("0", "1")):
        raise PreviewError("UNSUPPORTED_MERCHANT_RULE", "fields")
    available = _rank_ids(ranks)
    selected = _rank_ids(fields["user_rank[]"])
    if not selected <= available:
        raise PreviewError("INVALID_RANKS", "user_rank[]")
    known = required | OPTIONS.keys() | {"is_enable", "is_limit", "goods_ids"}
    dynamic = {k: v for k, v in fields.items() if k not in known}
    kind, gift = ("AMOUNT_OFF", "8") if fields["condition_type"] == "1" else ("QUANTITY_DISCOUNT", "6")
    scope = "ALL" if fields["is_all_goods"] == "1" else "SELECTED"
    observed = {
        "name": fields["rule_name"], "starts_at": _time(fields["start_time"], "starts_at"),
        "ends_at": _time(fields["end_time"], "ends_at"), "kind": kind, "tiers": _read_tiers(dynamic, gift),
        "scope": scope, "codes": _product_codes(fields.get("goods_ids", ""), scope, products, complete),
    }
    # Share the seven input validations, never the preview's assumed switch states.
    partial_empty = not complete and scope == "SELECTED" and not observed["codes"]
    normalized = rapido_preview({**observed, "scope": "ALL"} if partial_empty else observed, BRAND)["standard"]
    normalized["scope"] = scope
    _check_name(normalized["name"])
    return {
        **{key: normalized[key] for key in REQUEST_FIELDS},
        "enabled": _checked(fields, "is_enable", "on"), "period": "DAILY", "time_limit": _checked(fields, "is_limit"),
        "members": "ALL" if selected == available else "PARTIAL",
        **{flag: _checked(fields, key) for key, flag in OPTIONS.items()},
    }

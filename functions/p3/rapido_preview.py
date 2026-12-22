"""Build a read-only RAPIDO promotion draft from supplied configuration."""

import re
from decimal import Decimal
from unicodedata import category

from .validation import PreviewError, fields, text, timestamp


REQUEST_FIELDS = ("name", "starts_at", "ends_at", "kind", "tiers", "scope", "codes")
MONEY = re.compile(r"[0-9]{1,12}(?:\.[0-9]{1,2})?")
QUANTITY = re.compile(r"[0-9]+")
DISCOUNT = re.compile(r"[0-9]+(?:\.[0-9]+)?")


def _time(value, field):
    parsed = timestamp(value, field)
    if not value.endswith("+08:00"):
        raise PreviewError("BEIJING_TIME_REQUIRED", field)
    if "." in value:
        raise PreviewError("INVALID_TIMESTAMP", field)
    return parsed


def _positive(value, field, pattern, error):
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise PreviewError(error, field)
    number = Decimal(value)
    if number <= 0:
        raise PreviewError(error, field)
    return number


def _tiers(rows, kind):
    if not isinstance(rows, list) or not rows:
        raise PreviewError("INVALID_TIERS", "tiers")
    result = []
    previous = 0
    for index, row in enumerate(rows):
        threshold_field = f"tiers[{index}].threshold"
        value_field = f"tiers[{index}].value"
        fields(row, value_field if isinstance(row, dict) and "threshold" in row else threshold_field,
               ("threshold", "value"))
        if kind == "AMOUNT_OFF":
            threshold = _positive(row["threshold"], threshold_field, MONEY, "INVALID_AMOUNT")
            reduction = _positive(row["value"], value_field, MONEY, "INVALID_AMOUNT")
            if reduction > threshold:
                raise PreviewError("REDUCTION_EXCEEDS_THRESHOLD", value_field)
            normalized = {"threshold": format(threshold, ".2f"), "value": format(reduction, ".2f")}
        else:
            threshold = _positive(row["threshold"], threshold_field, QUANTITY, "INVALID_QUANTITY")
            discount = _positive(row["value"], value_field, DISCOUNT, "INVALID_DISCOUNT")
            if discount > 10:
                raise PreviewError("INVALID_DISCOUNT", value_field)
            rate = format(discount, "f")
            normalized = {"threshold": str(threshold), "value": rate.rstrip("0").rstrip(".") if "." in rate else rate}
        if threshold <= previous:
            raise PreviewError("THRESHOLD_NOT_INCREASING", threshold_field)
        previous = threshold
        result.append(normalized)
    return result


def _codes(raw, scope):
    if scope not in ("ALL", "SELECTED"):
        raise PreviewError("INVALID_SCOPE", "scope")
    if not isinstance(raw, list):
        raise PreviewError("INVALID_CODE", "codes")
    if scope == "ALL" and raw:
        raise PreviewError("ALL_WITH_CODES", "codes")
    if scope == "SELECTED" and not raw:
        raise PreviewError("CODES_REQUIRED", "codes")
    seen = set()
    for index, item in enumerate(raw):
        field = f"codes[{index}]"
        if not isinstance(item, str) or any(category(c) in ("Cc", "Cf", "Cs", "Zl", "Zp") for c in item):
            raise PreviewError("INVALID_CODE", field)
        code = item.strip()
        if not code or any(c.isspace() or c in ",，、;；|｜" for c in code):
            raise PreviewError("INVALID_CODE", field)
        if code in seen:
            raise PreviewError("DUPLICATE_CODE", field)
        seen.add(code)
    return sorted(seen)


def rapido_preview(body, brand_id):
    missing = next((key for key in REQUEST_FIELDS if not isinstance(body, dict) or key not in body), "name")
    fields(body, missing, REQUEST_FIELDS)
    name = text(body["name"], "name")
    if any(category(c) in ("Cc", "Cf", "Zl", "Zp") for c in name):
        raise PreviewError("INVALID_TEXT", "name")
    start = _time(body["starts_at"], "starts_at")
    end = _time(body["ends_at"], "ends_at")
    if end <= start:
        raise PreviewError("PROMOTION_WINDOW_INVALID", "ends_at")
    kind = body["kind"]
    if kind not in ("AMOUNT_OFF", "QUANTITY_DISCOUNT"):
        raise PreviewError("INVALID_KIND", "kind")
    tiers = _tiers(body["tiers"], kind)
    codes = _codes(body["codes"], body["scope"])
    standard = {
        "schema": "rapido-promotion-v1", "state": "DRAFT", "brand_id": brand_id, "shop_id": "sit-rapido-review",
        "name": name, "starts_at": body["starts_at"], "ends_at": body["ends_at"], "kind": kind,
        "tiers": tiers, "scope": body["scope"], "codes": codes,
        "enabled": True, "period": "DAILY", "time_limit": False, "members": "ALL", "allow_coupon": True,
        "allow_points": False, "allow_cash_coupon": False, "restore_market_price": False,
        "allow_red_packet": False, "allow_balance": False,
    }
    return {
        "status": "PREVIEW_READY", "issues": [], "standard": standard,
        "summary": {"tier_count": len(tiers), "code_count": len(codes)},
    }

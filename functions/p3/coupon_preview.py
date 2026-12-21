"""Validate private fixed-window coupons and preview whole-PLU replacement sets."""

from decimal import Decimal

from .price_preview import amount
from .validation import PreviewError, fields, promotion_plu, sequence, source_row, text, timestamp


# The downloaded template says 10,000 despite the upload dialog advertising 50,000.
IMPORT_LIMIT = 10_000


def _integer(value, field):
    if type(value) is not int or value <= 0:
        raise PreviewError("POSITIVE_INTEGER_REQUIRED", field)
    return value


def _window(raw, field):
    fields(raw, field, ("start", "end"))
    start, end = (timestamp(raw[k], f"{field}.{k}") for k in ("start", "end"))
    if not all(raw[k].endswith("+08:00") for k in ("start", "end")):
        raise PreviewError("BEIJING_TIME_REQUIRED", field)
    if start >= end:
        raise PreviewError("INVALID_WINDOW", field)
    return start, end


def _tiers(body, ordinary):
    unit, benefit = body["unit"], body["benefit"]
    if unit not in ("AMOUNT", "COUNT") or (ordinary and unit != "AMOUNT"):
        raise PreviewError("INVALID_THRESHOLD_UNIT", "unit")
    if benefit not in ("REDUCTION", "DISCOUNT"):
        raise PreviewError("INVALID_BENEFIT", "benefit")
    tiers = sequence(body["tiers"], "tiers", minimum=1, limit=1 if ordinary else IMPORT_LIMIT)
    result = []
    for index, row in enumerate(tiers):
        key = f"tiers[{index}]"
        fields(row, key, ("threshold", "value"))
        parse = amount if unit == "AMOUNT" else _integer
        threshold = parse(row["threshold"], key + ".threshold")
        value = amount(row["value"], key + ".value")
        if result and Decimal(threshold) <= Decimal(result[-1]["threshold"]):
            raise PreviewError("THRESHOLDS_NOT_INCREASING", key + ".threshold")
        if benefit == "DISCOUNT" and Decimal(value) >= 10:
            raise PreviewError("INVALID_DISCOUNT", key + ".value")
        if benefit == "REDUCTION" and unit == "AMOUNT" and Decimal(value) > Decimal(threshold):
            raise PreviewError("REDUCTION_EXCEEDS_THRESHOLD", key + ".value")
        result.append({"threshold": threshold, "value": value})
    return result


def _previous(snapshot, reference):
    previous = snapshot.get("previous")
    if reference is None:
        if previous is not None:
            raise PreviewError("UNEXPECTED_PREVIOUS", "snapshot.previous")
        return set()
    if previous is None:
        return None
    fields(previous, "snapshot.previous", ("activity", "version", "plu_codes", "scope"), ("source_rows",))
    if previous["activity"] != reference or previous["scope"] != "ALL_SKUS":
        raise PreviewError("ACTIVITY_SCOPE_MISMATCH", "snapshot.previous")
    text(previous["version"], "snapshot.previous.version")
    codes = sequence(previous["plu_codes"], "snapshot.previous.plu_codes", limit=IMPORT_LIMIT)
    result = {promotion_plu(code, "snapshot.previous.plu_codes") for code in codes}
    if len(result) != len(codes):
        raise PreviewError("DUPLICATE_PREVIOUS_PRODUCT", "snapshot.previous.plu_codes")
    if "source_rows" in previous:
        numbers = sequence(previous["source_rows"], "snapshot.previous.source_rows",
                           minimum=len(codes), limit=len(codes))
        if len({source_row(n, "snapshot.previous.source_rows") for n in numbers}) != len(codes):
            raise PreviewError("DUPLICATE_SOURCE_ROW", "snapshot.previous.source_rows")
    return result


def _products(raw, previous):
    if isinstance(raw, list) and len(raw) > IMPORT_LIMIT:
        raise PreviewError("VERIFY_TEMPLATE_LIMIT", "products")
    rows, numbers, codes = [], set(), set()
    for index, row in enumerate(sequence(raw, "products", minimum=1, limit=IMPORT_LIMIT)):
        key = f"products[{index}]"
        fields(row, key, ("source_row", "plu"))
        number = source_row(row["source_row"], key + ".source_row")
        code = promotion_plu(row["plu"], key + ".plu")
        if number in numbers or code in codes:
            raise PreviewError("DUPLICATE_TARGET", key)
        numbers.add(number)
        codes.add(code)
        state = "UNKNOWN" if previous is None else ("UNCHANGED" if code in previous else "ADDED")
        rows.append({"source_row": number, "plu": code, "state": state})
    delta = None if previous is None else {
        "added": sorted(codes - previous), "removed": sorted(previous - codes),
        "unchanged": sorted(previous & codes),
    }
    return rows, delta


def coupon_preview(body, snapshot, *, ordinary):
    required = ("claim", "use", "distribution", "quantity", "per_person", "unit", "benefit",
                "tiers", "scope", "products")
    if ordinary:
        required += ("channel",)
    fields(body, "settings", required, ("excluded", "replace_activity"))
    fields(snapshot, "snapshot.data", (), ("previous",))
    if body["distribution"] != "PRIVATE_QR":
        raise PreviewError("PRIVATE_QR_REQUIRED", "distribution")
    if ordinary and body["channel"] not in ("MINI_PROGRAM", "OFFLINE"):
        raise PreviewError("INVALID_CHANNEL", "channel")
    if body["scope"] != "ALL_SKUS" or body.get("excluded", []) != []:
        raise PreviewError("IMPORTED_PLU_SCOPE_REQUIRED", "scope")
    quantity = _integer(body["quantity"], "quantity")
    if quantity > 10_000_000 or _integer(body["per_person"], "per_person") > quantity:
        raise PreviewError("INVALID_QUANTITY_OR_LIMIT", "quantity")
    _, claim_end = _window(body["claim"], "claim")
    _, use_end = _window(body["use"], "use")
    issues = []
    if claim_end > use_end:
        issues.append({"reason": "CLAIM_AFTER_EXPIRY", "field": "claim.end"})
    tiers = _tiers(body, ordinary)
    if "replace_activity" in body:
        text(body["replace_activity"], "replace_activity")
    previous = _previous(snapshot, body.get("replace_activity"))
    if previous is None:
        issues.append({"reason": "PREVIOUS_PRODUCTS_UNKNOWN", "field": "snapshot.previous"})
    rows, delta = _products(body["products"], previous)
    rules = {k: v for k, v in body.items() if k not in ("products", "excluded")}
    rules["tiers"] = tiers
    original = snapshot.get("previous") or {}
    result = {"rules": rules, "rows": rows, "delta": delta, "issues": issues,
              "previous_version": original.get("version")}
    if "source_rows" in original:
        indexes = dict(zip(original["plu_codes"], original["source_rows"]))
        result["removed_source_rows"] = {code: indexes[code] for code in delta["removed"]}
    return result

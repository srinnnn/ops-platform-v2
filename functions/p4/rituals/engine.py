"""Compare every applicable channel, counting conclusions once per confirmed code."""

from collections import Counter, defaultdict
import time

from .domain import StandardRow, valid_capture_time


def _conclusion(statuses):
    if "FAIL" in statuses:
        return "FAIL"
    return "INCOMPLETE" if "INCOMPLETE" in statuses else "PASS"


def _index(catalogue, now):
    reasons = []
    if not catalogue.get("complete") or catalogue.get("errors"):
        reasons.append("CATALOGUE_INCOMPLETE")
    if not catalogue.get("shop_id") or not catalogue.get("shop_name", "").strip():
        reasons.append("SHOP_IDENTITY_UNVERIFIED")
    if not valid_capture_time(catalogue["captured_at"], now):
        reasons.append("CAPTURE_EXPIRED")
    items = defaultdict(list)
    seen = set()
    for item in catalogue["items"]:
        key = item["product_id"], item["sku_id"]
        if key in seen:
            reasons.append("DUPLICATE_SKU_EVIDENCE")
        seen.add(key)
        if not item.get("sku_code"):
            reasons.append("SKU_FIELDS_INCOMPLETE")
        items[item.get("sku_code")].append(item)
    # Mini price queries can also return products absent from the live catalogue.
    live_products = {item["product_id"] for item in catalogue["items"] if item.get("live")}
    if len(live_products) > catalogue["product_count"]:
        reasons.append("CATALOGUE_INCOMPLETE")
    return catalogue, items, Counter(catalogue["requested_codes"]), list(dict.fromkeys(reasons))


def _compare(row, index):
    matches = []
    if index is None:
        catalogue, reasons = {}, ["CHANNEL_NOT_READ"]
    else:
        catalogue, items, requested, common = index
        reasons = common.copy()
        if requested[row.code] != 1:
            reasons.append("CODE_SCOPE_NOT_READ")
        found = items.get(row.code, [])
        if not any(item["live"] for item in found):
            reasons.append("NOT_LIVE" if found else "NOT_FOUND")
        for item in found:
            price = item.get("price_minor")
            valid = item.get("verified") and type(price) is int and price >= 0
            if not valid:
                reasons.append("SKU_FIELDS_INCOMPLETE")
            difference = None if price is None else price - row.price_minor
            if not item["live"]:
                status = "NOT_LIVE"
            elif difference:
                status = "FAIL"
            else:
                status = "PASS" if valid else "INCOMPLETE"
            matches.append({**item, "status": status, "actual_minor": price, "difference_minor": difference})
    mismatch = any(item["status"] == "FAIL" for item in matches)
    return {
        "status": "FAIL" if mismatch else "INCOMPLETE" if reasons else "PASS",
        "complete": not reasons, "reasons": list(dict.fromkeys(reasons)), "matches": matches,
        "shop_id": catalogue.get("shop_id", ""), "shop_name": catalogue.get("shop_name", ""),
    }


def verify_rituals_batch(rows: list[StandardRow], catalogues: list[dict], *, now: float | None = None) -> dict:
    now = time.time() if now is None else now
    if not rows or len({row.code for row in rows}) != len(rows):
        raise ValueError("INVALID_STANDARD_SCOPE")
    by_channel = {catalogue["channel"]: _index(catalogue, now) for catalogue in catalogues}
    if len(by_channel) != len(catalogues):
        raise ValueError("DUPLICATE_CAPTURE_CHANNEL")
    output = []
    complete = True
    for row in rows:
        channels = {channel.value: _compare(row, by_channel.get(channel)) for channel in row.channels}
        # Missing evidence stays visible even when another SKU proves a mismatch.
        complete &= all(detail["complete"] for detail in channels.values())
        output.append({
            "code": row.code, "name": row.name, "specification": row.specification,
            "price_minor": row.price_minor, "source_pages": sorted({r.page for r in row.source_regions}),
            "channels": channels, "status": _conclusion([detail["status"] for detail in channels.values()]),
        })
    counts = Counter(row["status"] for row in output)
    return {
        "status": _conclusion(counts), "complete": complete, "total": len(output),
        "counts": {status: counts[status] for status in ("PASS", "FAIL", "INCOMPLETE")},
        "rows": output, "price_field": "base_sale_price", "captured_channels": list(by_channel),
    }

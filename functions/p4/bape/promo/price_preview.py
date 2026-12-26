"""BAPE V24 adjustment comparisons over supplied normalized rows."""

import re
from collections import Counter, defaultdict
from decimal import Decimal

from .validation import PreviewError, fields, sequence, source_row, text, timestamp


PRODUCT = re.compile(r"[A-Z0-9]{13}")
SKU = re.compile(r"[A-Z0-9]{14,64}")
AMOUNT = re.compile(r"[0-9]{1,12}(?:\.[0-9]{1,2})?")
OBSERVATION_FIELDS = (
    "product_code", "sku_code", "product_id", "sku_id", "sale_price", "tag_price", "sku_status", "price_type",
)


def amount(value, field):
    if not isinstance(value, str) or not AMOUNT.fullmatch(value) or Decimal(value) <= 0:
        raise PreviewError("INVALID_PRICE", field)
    return format(Decimal(value), ".2f")


def _source_targets(raw, grain):
    result, seen_rows = [], set()
    pattern = PRODUCT if grain == "PLU" else SKU
    for row in sequence(raw, "targets", limit=10000, minimum=1):
        fields(row, "targets", ("source_row", "code", "target_price"), ("product_code",))
        number = source_row(row["source_row"], "targets.source_row")
        if number in seen_rows:
            raise PreviewError("DUPLICATE_SOURCE_ROW", "targets.source_row")
        seen_rows.add(number)
        code = text(row["code"], "targets.code", limit=64)
        if not pattern.fullmatch(code):
            raise PreviewError("INVALID_PRODUCT_CODE" if grain == "PLU" else "INVALID_SKU_CODE", "targets.code")
        product = row.get("product_code")
        if product is not None:
            if (not PRODUCT.fullmatch(text(product, "targets.product_code", limit=13))
                    or not code.startswith(product)):
                raise PreviewError("SKU_PRODUCT_CONFLICT", "targets.product_code")
        result.append((number, code, product, amount(row["target_price"], "targets.target_price")))
    return result


def _observations(value):
    by_product, by_sku = defaultdict(list), defaultdict(list)
    product_ids = defaultdict(set)
    for raw in sequence(value, "snapshot.prices", limit=10000):
        row = fields(raw, "snapshot.prices", OBSERVATION_FIELDS)
        product = text(row["product_code"], "snapshot.prices.product_code", limit=13)
        sku = text(row["sku_code"], "snapshot.prices.sku_code", limit=64)
        if not PRODUCT.fullmatch(product) or not SKU.fullmatch(sku):
            raise PreviewError("INVALID_SNAPSHOT_IDENTITY", "snapshot.prices")
        try:
            identity = text(row["product_id"], "snapshot.prices.product_id")
        except PreviewError:
            identity = None
        product_ids[product].add(identity)
        by_product[product].append(row)
        by_sku[sku].append(row)
    conflicting_products = {product for product, ids in product_ids.items() if len(ids) != 1 or None in ids}
    return by_product, by_sku, conflicting_products


def _observation_issue(observed, source_product, by_sku, conflicting_products):
    product, sku = observed["product_code"], observed["sku_code"]
    try:
        text(observed["sku_id"], "snapshot.prices.sku_id")
    except PreviewError:
        return "BACKEND_IDENTITY_CONFLICT"
    if not sku.startswith(product) or len(by_sku[sku]) != 1 or product in conflicting_products:
        return "BACKEND_IDENTITY_CONFLICT"
    if source_product is not None and source_product != product:
        return "BACKEND_IDENTITY_CONFLICT"
    if observed["sku_status"] != "启用中" or observed["price_type"] != "标准价格":
        return "SKU_STATUS_OR_PRICE_TYPE_UNSUPPORTED"
    return None


def price_preview(body, brand_id):
    fields(body, "request", ("mode", "grain", "targets", "snapshot"))
    mode, grain = body["mode"], body["grain"]
    if grain not in ("PLU", "SKU"):
        raise PreviewError("INVALID_PRICE_GRAIN", "grain")
    if mode != "DIRECT":
        raise PreviewError("INVALID_PRICE_MODE_SETTINGS", "mode")
    snapshot = fields(body["snapshot"], "snapshot", ("brand_id", "observed_at", "prices"))
    if snapshot["brand_id"] != brand_id:
        raise PreviewError("SNAPSHOT_BRAND_MISMATCH", "snapshot.brand_id")
    timestamp(snapshot["observed_at"], "snapshot.observed_at")
    targets = _source_targets(body["targets"], grain)
    by_product, by_sku, conflicting_products = _observations(snapshot["prices"])
    rows, issues = [], []
    target_counts = Counter(code for _, code, _, _ in targets)
    for number, code, source_product, target in targets:
        target_issue = {"source_row": number, "code": code}
        matches = (by_product if grain == "PLU" else by_sku).get(code, [])
        if target_counts[code] > 1:
            issues.append({**target_issue, "reason": "TARGET_SKU_DUPLICATE"})
            continue
        if not matches:
            issues.append({**target_issue, "reason": "NOT_FOUND"})
        for observed in matches:
            reason = _observation_issue(observed, source_product, by_sku, conflicting_products)
            if reason is None:
                try:
                    sale = amount(observed["sale_price"], "snapshot.prices.sale_price")
                    tag = amount(observed["tag_price"], "snapshot.prices.tag_price")
                except PreviewError:
                    reason = "BACKEND_PRICE_INVALID"
            if reason:
                issues.append({"source_row": number, "code": observed["sku_code"], "reason": reason})
                continue
            rows.append({
                "source_row": number, "product_code": observed["product_code"], "sku_code": observed["sku_code"],
                "product_id": observed["product_id"], "sku_id": observed["sku_id"],
                "current_price": sale, "target_price": target, "tag_price": tag,
                "difference": format(Decimal(target) - Decimal(sale), ".2f"),
                "state": "UNCHANGED" if sale == target else "CHANGE",
            })
    changed = sum(row["state"] == "CHANGE" for row in rows)
    return {
        "mode": mode, "grain": grain, "status": "NEEDS_INPUT" if issues else "PREVIEW_READY",
        "observed_at": snapshot["observed_at"],
        "rows": rows, "issues": issues,
        "summary": {"input_rows": len(targets), "matched_skus": len(rows), "changed_skus": changed,
                    "unchanged_skus": len(rows) - changed, "issues": len(issues)},
    }

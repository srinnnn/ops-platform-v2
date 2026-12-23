"""Read-only P3 previews for the M48 clearance workflows."""

import re
from datetime import date
from hashlib import sha256

from .clearance_rules import (
    KIC_FORMAT, MAX_BATCH_SIZE, RULE_VERSION, apply_adjustments, build_pool, classify_row,
    eligibility, resolve_supplements,
)
from .validation import PreviewError, fields, sequence, text, timestamp


APPLICATION = "p3-anf-hco-clearance-config"
BRANDS = {
    "e4df136a99874a164cf5910e8f8921c9": ("ANF", "unex2"),
    "ac21743329a6a4f80f7be4438c19c5ef": ("HCO", "hco"),
}
PRODUCT_FIELDS = ("source_row", "code", "brand", "group", "gender", "price_type", "on_sale", "stock", "marked")
GROUPS = {"女", "男"}
MAX_CODES = 15000


def product_code(value, field):
    value = text(value, field, limit=64)
    if not KIC_FORMAT.fullmatch(value):
        raise PreviewError("INVALID_PRODUCT_CODE", field)
    return value


def codes(values, field):
    return [product_code(value, field) for value in sequence(values, field, limit=MAX_CODES)]


def plan_date(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        raise PreviewError("INVALID_DATE", "category_date")
    try:
        return date.fromisoformat(value).strftime("%m%d")
    except ValueError as exc:
        raise PreviewError("INVALID_DATE", "category_date") from exc


def snapshot(payload, brand_id, required):
    value = fields(payload, "snapshot", ("brand_id", "observed_at", required))
    if value["brand_id"] != brand_id:
        raise PreviewError("PREVIEW_SCOPE_MISMATCH", "snapshot.brand_id")
    timestamp(value["observed_at"], "snapshot.observed_at")
    return value


def product_rows(products, brand):
    rows = []
    seen_rows = set()
    for value in sequence(products, "snapshot.products", limit=30000):
        row = fields(value, "snapshot.products", PRODUCT_FIELDS)
        src = row["source_row"]
        if type(src) is not int or not 4 <= src <= 1048576 or src in seen_rows:
            raise PreviewError("INVALID_SOURCE_ROW", "snapshot.products.source_row")
        seen_rows.add(src)
        group = row["group"]
        if group not in (f"{brand}女", f"{brand}男"):
            raise PreviewError("PREVIEW_SCOPE_MISMATCH", "snapshot.products.group")
        stock = row["stock"]
        on_sale = row["on_sale"]
        if ((stock is not None and (type(stock) is not int or abs(stock) > 10**9))
                or (on_sale is not None and (not isinstance(on_sale, str) or len(on_sale) > 50))
                or type(row["marked"]) is not bool):
            raise PreviewError("INVALID_PRODUCT_STATUS", "snapshot.products")
        adapted = {
            "商品编号": product_code(row["code"], "snapshot.products.code"),
            "Brand2": text(row["brand"], "snapshot.products.brand", limit=50),
            "时间备注": group, "性别": text(row["gender"], "snapshot.products.gender", limit=1),
            "RP/RL": row["price_type"], "在售款": on_sale, "库存": stock,
            "sale专区": "Y-新增" if row["marked"] else "",
        }
        if row["price_type"] not in ("RP", "RL", None, ""):
            raise PreviewError("INVALID_PRODUCT_STATUS", "snapshot.products.price_type")
        try:
            classify_row(src, adapted)
        except ValueError as exc:
            raise PreviewError("INVALID_PRODUCT_GROUP", "snapshot.products") from exc
        rows.append((src, adapted))
    return sorted(rows)


def split_batches(members):
    return [members[offset:offset + MAX_BATCH_SIZE] for offset in range(0, len(members), MAX_BATCH_SIZE)]


def member_digest(members):
    return sha256("\n".join(sorted(members)).encode("utf-8")).hexdigest()


def price_plan(payload, brand_id, brand, gender, mode):
    source = snapshot(payload["snapshot"], brand_id, "products")
    rows = product_rows(source["products"], brand)
    supplements = codes(payload.get("supplements", []), "supplements")
    exclusions = codes(payload.get("exclusions", []), "exclusions")
    group = brand + gender
    try:
        pool = build_pool(rows, mode == "new")
        resolved = resolve_supplements(rows, supplements)
    except ValueError as exc:
        raise PreviewError("PRICE_SCOPE_REQUIRES_REVIEW", "snapshot.products") from exc
    if any(value != group for value in resolved.values()):
        raise PreviewError("PREVIEW_SCOPE_MISMATCH", "supplements")
    members, reconciliation = apply_adjustments(pool[group], supplements, exclusions)
    review = [{"source_row": number, "code": row["商品编号"], "reason": reason}
              for number, row in rows if row["时间备注"] == group
              and (mode == "rebuild" or row["sale专区"] == "Y-新增")
              if (reason := eligibility(row))]
    return source, members, {"reconciliation": reconciliation, "excluded_rows": review}


def merge_plan(payload, brand_id, gender, category):
    source = snapshot(payload["snapshot"], brand_id, "categories")
    sources = []
    product_list = []
    seen_ids = set()
    for candidate in sequence(source["categories"], "snapshot.categories", limit=300):
        item = fields(candidate, "snapshot.categories", ("id", "name", "count", "codes", "status", "sync_status"))
        name = text(item["name"], "snapshot.categories.name")
        if name in {category, "TEST " + category}:
            raise PreviewError("TARGET_ALREADY_EXISTS", "snapshot.categories.name", status=409)
        if "全部整合" not in name and "新增" not in name:
            continue
        if ("男" in name) == ("女" in name):
            raise PreviewError("AMBIGUOUS_SOURCE_CATEGORY", "snapshot.categories.name")
        if gender not in name:
            continue
        category_id = text(item["id"], "snapshot.categories.id")
        members = codes(item["codes"], "snapshot.categories.codes")
        if (item["status"] != "VALID" or item["sync_status"] != "SYNCED" or category_id in seen_ids
                or type(item["count"]) is not int or item["count"] != len(members)
                or len(set(members)) != len(members) or ("全部整合" in name and not members)):
            raise PreviewError("INVALID_SOURCE_CATEGORY", "snapshot.categories")
        seen_ids.add(category_id)
        sources.append({"id": category_id, "name": name, "member_count": len(members),
                        "members_sha256": member_digest(members)})
        product_list.extend(members)
    if not sources:
        raise PreviewError("NO_SOURCE_CATEGORIES", "snapshot.categories")
    unique = list(dict.fromkeys(product_list))
    return source, unique, {"categories": sources, "raw_count": len(product_list),
                            "duplicates": len(product_list) - len(unique)}


def clearance_preview(payload, brand_id):
    required = ("mode", "gender", "category_date", "snapshot")
    optional = ("supplements", "exclusions")
    fields(payload, "request", required, optional)
    brand, channel = BRANDS[brand_id]
    gender = text(payload["gender"], "gender", limit=1)
    if gender not in GROUPS:
        raise PreviewError("INVALID_GENDER", "gender")
    mode = payload["mode"]
    if mode not in ("new", "merge", "rebuild"):
        raise PreviewError("INVALID_MODE", "mode")
    day = plan_date(payload["category_date"])
    target = f"{day} 新增 {brand} {gender}装" if mode == "new" else f"{day} 全部整合 {gender}"
    if mode == "merge":
        fields(payload, "request", required)
        source, members, details = merge_plan(payload, brand_id, gender, target)
    else:
        source, members, details = price_plan(payload, brand_id, brand, gender, mode)
    if not members:
        raise PreviewError("EMPTY_CLEARANCE_PLAN", "snapshot")
    return {
        "mode": mode, "channel": channel, "gender": gender, "category_date": payload["category_date"], "target_category": target, "rule_version": RULE_VERSION,
        "observed_at": source["observed_at"], "member_count": len(members),
        "members_sha256": member_digest(members), "batches": split_batches(members),
        **details,
    }

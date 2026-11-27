"""ANF/HCO category rule preview over confirmed new products and supplied order."""

from datetime import date

from .validation import PreviewError, fields, sequence, source_row, text, timestamp


CATEGORIES = ("男上", "男下", "女上", "女下", "裙装")
IMAGE_PRIORITY = {"SCENE_MODEL": 0, "MODEL": 1, "WHITE": 2}


def _code(value, field):
    if isinstance(value, str):
        value = value.strip()
    code = text(value, field)
    if code.startswith("#"):
        raise PreviewError("INVALID_PRODUCT_CODE", field)
    return code


def _date(value):
    try:
        listing_date = date.fromisoformat(value)
    except (TypeError, ValueError) as exc:
        raise PreviewError("INVALID_LISTING_DATE", "listing_date") from exc
    if value != listing_date.isoformat():
        raise PreviewError("INVALID_LISTING_DATE", "listing_date")
    return value


def _new_products(raw, seen_codes, seen_rows):
    products = []
    for item in sequence(raw, "groups.new_products", limit=5000, minimum=1):
        fields(item, "groups.new_products", ("code", "source_row", "grade"))
        code = _code(item["code"], "groups.new_products.code")
        row = source_row(item["source_row"], "groups.new_products.source_row")
        grade = item["grade"]
        if not isinstance(grade, str) or grade not in IMAGE_PRIORITY:
            raise PreviewError("IMAGE_GRADE_UNCONFIRMED", "groups.new_products.grade")
        if code in seen_codes:
            raise PreviewError("DUPLICATE_NEW_PRODUCT", "groups.new_products.code")
        if row in seen_rows:
            raise PreviewError("DUPLICATE_SOURCE_ROW", "groups.new_products.source_row")
        seen_codes.add(code)
        seen_rows.add(row)
        products.append({"code": code, "source_row": row, "grade": grade})
    return sorted(products, key=lambda p: (IMAGE_PRIORITY[p["grade"]], p["source_row"]))


def sort_preview(body, brand_id):
    fields(body, "request", ("listing_date", "groups"))
    listing_date = _date(body["listing_date"])
    seen_categories, seen_codes, seen_source_rows = set(), set(), set()
    groups, issues = [], []
    for group in sequence(body["groups"], "groups", limit=len(CATEGORIES), minimum=1):
        fields(group, "groups", ("category", "new_products", "snapshot"))
        category = group["category"]
        if category not in CATEGORIES:
            raise PreviewError("INVALID_SORT_CATEGORY", "groups.category")
        if category in seen_categories:
            raise PreviewError("DUPLICATE_SORT_CATEGORY", "groups.category")
        seen_categories.add(category)
        snapshot = fields(group["snapshot"], "groups.snapshot", ("brand_id", "observed_at", "rule_code", "published", "order"))
        if snapshot["brand_id"] != brand_id:
            raise PreviewError("SNAPSHOT_BRAND_MISMATCH", "groups.snapshot.brand_id")
        timestamp(snapshot["observed_at"], "groups.snapshot.observed_at")
        rule_code = text(snapshot["rule_code"], "groups.snapshot.rule_code")
        if type(snapshot["published"]) is not bool:
            raise PreviewError("INVALID_RULE_STATUS", "groups.snapshot.published")
        before = [_code(code, "groups.snapshot.order") for code in sequence(snapshot["order"], "groups.snapshot.order", limit=10000)]
        if len(set(before)) != len(before):
            raise PreviewError("DUPLICATE_RULE_PRODUCT", "groups.snapshot.order")
        products = _new_products(group["new_products"], seen_codes, seen_source_rows)
        new_order = [product["code"] for product in products]
        new_codes = set(new_order)
        published = snapshot["published"]
        if not published:
            issues.append({"category": category, "reason": "RULE_NOT_PUBLISHED"})
        proposed = new_order + [code for code in before if code not in new_codes] if published else None
        groups.append({
            "category": category, "rule_code": rule_code, "published": published,
            "observed_at": snapshot["observed_at"], "new_products": products,
            "before_order": before, "proposed_order": proposed,
            "changed": proposed != before if published else None,
        })
    return {
        "listing_date": listing_date, "status": "NEEDS_INPUT" if issues else "PREVIEW_READY",
        "groups": groups, "issues": issues,
        "summary": {"groups": len(groups), "new_products": len(seen_codes),
                    "changed_groups": sum(group["changed"] is True for group in groups), "issues": len(issues)},
    }

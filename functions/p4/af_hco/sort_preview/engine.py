"""Pure preview over confirmed image grades and supplied category orders."""
from datetime import date, datetime
import re

CATEGORIES = ("男上", "男下", "女上", "女下", "裙装")
IMAGE_PRIORITY = {"SCENE_MODEL": 0, "MODEL": 1, "WHITE": 2}


class PreviewError(ValueError):
    pass


def fields(value, *keys):
    if not isinstance(value, dict) or set(value) != set(keys):
        raise PreviewError("INVALID_FIELDS")


def sequence(value, minimum, maximum):
    if not isinstance(value, list) or not minimum <= len(value) <= maximum:
        raise PreviewError("INVALID_LIST")
    return value


def code(value):
    if isinstance(value, str):
        value = value.strip()
    if (not isinstance(value, str) or not 1 <= len(value) <= 160 or value.startswith("#")
            or re.search(r"[\x00-\x1f\x7f\ud800-\udfff\ufffe\uffff]", value)):
        raise PreviewError("INVALID_PRODUCT_CODE")
    return value


def snapshot(raw, brand_id):
    # A plain array supplies just the current order. A full rule also carries
    # provenance and may explicitly block proposals for an unpublished rule.
    meta = {"published": True}
    if isinstance(raw, dict):
        fields(raw, "brand_id", "observed_at", "rule_code", "published", "order")
        if raw["brand_id"] != brand_id:
            raise PreviewError("SNAPSHOT_BRAND_MISMATCH")
        stamp = raw["observed_at"]
        if not isinstance(stamp, str) or not re.fullmatch(
            r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?(?:Z|[+-][0-9]{2}:[0-9]{2})", stamp
        ):
            raise PreviewError("INVALID_TIMESTAMP")
        try:
            datetime.fromisoformat(stamp)
        except ValueError as exc:
            raise PreviewError("INVALID_TIMESTAMP") from exc
        rule = raw["rule_code"]
        if (type(raw["published"]) is not bool or not isinstance(rule, str) or rule != rule.strip()
                or not 1 <= len(rule) <= 160 or re.search(r"[\x00-\x1f\x7f\ud800-\udfff]", rule)):
            raise PreviewError("INVALID_RULE_STATUS")
        meta = dict(published=raw["published"], rule_code=rule, observed_at=stamp)
        raw = raw["order"]
    before = [code(item) for item in sequence(raw, 0, 10000)]
    if len(set(before)) != len(before):
        raise PreviewError("DUPLICATE_RULE_PRODUCT")
    return before, meta


def sort_preview(body, brand_id):
    fields(body, "listing_date", "groups")
    day = body["listing_date"]
    try:
        if date.fromisoformat(day).isoformat() != day:
            raise ValueError
    except (ValueError, TypeError) as exc:
        raise PreviewError("INVALID_LISTING_DATE") from exc

    categories, codes, rows = set(), set(), set()
    groups, issues = [], []
    for group in sequence(body["groups"], 1, len(CATEGORIES)):
        fields(group, "category", "new_products", "snapshot")
        category = group["category"]
        if category not in CATEGORIES:
            raise PreviewError("INVALID_SORT_CATEGORY")
        if category in categories:
            raise PreviewError("DUPLICATE_SORT_CATEGORY")
        categories.add(category)
        before, meta = snapshot(group["snapshot"], brand_id)
        products = []
        for item in sequence(group["new_products"], 1, 5000):
            if not isinstance(item, dict) or not isinstance(item.get("grade"), str) or item["grade"] not in IMAGE_PRIORITY:
                raise PreviewError("IMAGE_GRADE_UNCONFIRMED")
            fields(item, "code", "source_row", "grade")
            sku, row = code(item["code"]), item["source_row"]
            if type(row) is not int or not 2 <= row <= 1048576:
                raise PreviewError("INVALID_SOURCE_ROW")
            if sku in codes:
                raise PreviewError("DUPLICATE_NEW_PRODUCT")
            if row in rows:
                raise PreviewError("DUPLICATE_SOURCE_ROW")
            codes.add(sku)
            rows.add(row)
            products.append(dict(code=sku, source_row=row, grade=item["grade"]))
        products.sort(key=lambda p: (IMAGE_PRIORITY[p["grade"]], p["source_row"]))
        proposed = None
        if meta["published"]:
            front = [item["code"] for item in products]
            moved = set(front)
            proposed = front + [sku for sku in before if sku not in moved]
        else:
            issues.append(dict(category=category, reason="RULE_NOT_PUBLISHED"))
        groups.append(dict(category=category, **meta, ordered_new_products=products, before_order=before,
                           proposed_order=proposed, changed=proposed != before if proposed is not None else None))
    return dict(listing_date=day, read_only=True, status="NEEDS_INPUT" if issues else "PREVIEW_READY",
                groups=groups, issues=issues, summary=dict(groups=len(groups), new_products=len(codes),
                changed_groups=sum(group["changed"] is True for group in groups), issues=len(issues)))

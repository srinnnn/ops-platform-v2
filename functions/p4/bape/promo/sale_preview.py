"""Read-only SALE comparison within one prevalidated shop snapshot."""

import re
from collections import Counter, defaultdict
from decimal import Decimal
from urllib.parse import parse_qs, quote

from .price_preview import amount
from .validation import PreviewError, fields, promotion_plu, promotion_text, sequence, source_row, text


def _price(value):
    try:
        price = amount(value, "price")
    except PreviewError:
        return None
    return price if Decimal(price) <= Decimal("999999999.99") else None


def _group_key(item):
    return (promotion_text(item["zone"], "zone"), text(item["gender"], "gender"), text(item["category"], "category"))


def _groups(raw):
    groups, parents = {}, {}
    for item in sequence(raw, "groups", limit=10000):
        fields(item, "groups", ("zone", "gender", "category", "subcategory"))
        key = _group_key(item)
        child = promotion_text(item["subcategory"], "subcategory")
        if key in groups or parents.setdefault(child, key[0]) != key[0]:
            raise PreviewError("AMBIGUOUS_SALE_GROUP", "groups")
        groups[key] = child
    if any(zone in parents for zone, _, _ in groups):
        raise PreviewError("SALE_GROUP_ROLE_CONFLICT", "groups")
    return groups


def _valid_id(value):
    return isinstance(value, str) and re.fullmatch(r"[1-9][0-9]{0,63}", value) is not None


def _attribute_values(raw):
    by_name, counts = defaultdict(list), Counter()
    for item in sequence(raw, "snapshot.values", limit=10000):
        fields(item, "snapshot.values", ("name",), ("id",))
        name = promotion_text(item["name"], "snapshot.values.name")
        value_id = item.get("id")
        if _valid_id(value_id):
            counts[value_id] += 1
        by_name[name].append(value_id)
    ids, conflicts = {}, {}
    for name, matches in by_name.items():
        value_id = matches[0]
        if len(matches) > 1 or (_valid_id(value_id) and counts[value_id] > 1):
            conflicts[name] = "AMBIGUOUS_BANNER_VALUE"
        elif not _valid_id(value_id):
            conflicts[name] = "BANNER_VALUE_ID_MISSING"
        else:
            ids[name] = value_id
    return ids, conflicts


def _menus(raw, *, existing):
    result = {}
    required = ("zone", "banner", "title", "image_ref", "visible") + (("link",) if existing else ())
    for item in sequence(raw, "navigation", limit=10000):
        fields(item, "navigation", required)
        key = (promotion_text(item["zone"], "navigation.zone"), promotion_text(item["banner"], "navigation.banner"))
        if key in result:
            raise PreviewError("AMBIGUOUS_SALE_NAVIGATION", "navigation")
        if type(item["visible"]) is not bool:
            raise PreviewError("INVALID_VISIBILITY", "navigation.visible")
        result[key] = {"title": text(item["title"], "navigation.title"),
                       "image_ref": text(item["image_ref"], "navigation.image_ref", limit=1024),
                       "visible": item["visible"]}
        if existing:
            result[key]["link"] = text(item["link"], "navigation.link", limit=2048)
    return result


def _existing_zones(original, attribute_id, ids, issues):
    # A menu label can be stale. Its link determines which products actually appear.
    labels = {f"{attribute_id}-{value_id}": name for name, value_id in ids.items()}
    zones = defaultdict(set)
    for (zone, banner), menu in original.items():
        zones[banner].add(zone)
        path, _, query = menu["link"].partition("?")
        pairs = parse_qs(query.split("#", 1)[0], keep_blank_values=True).get("propIds", [])
        linked = labels.get(pairs[0]) if path == "/pages/plp/plp" and len(pairs) == 1 else None
        if linked is not None:
            zones[linked].add(zone)
        if linked != banner:
            issues.append({"zone": zone, "banner": banner, "linked_banner": linked,
                           "reason": "NAVIGATION_LINK_MISMATCH" if linked else "NAVIGATION_LINK_UNKNOWN"})
    return zones


def _navigation(expected, requested, original, zones, attribute_id, ids, conflicts, issues):
    result = []
    for zone, banner in dict.fromkeys([*expected, *requested]):
        key = (zone, banner)
        before, after = original.get(key), requested.get(key)
        reason = None
        if key not in expected or after is None:
            reason = "UNRELATED_NAVIGATION" if after else "NAVIGATION_MISSING"
        elif not _valid_id(attribute_id):
            reason = "BANNER_ATTRIBUTE_ID_MISSING"
        elif banner not in ids:
            reason = conflicts.get(banner, "BANNER_VALUE_MISSING")
        elif zones[banner] - {zone}:
            reason = "NAVIGATION_GROUP_CONFLICT"
        if reason:
            state = "BLOCKED"
            issues.append({"zone": zone, "banner": banner, "reason": reason})
            if after is not None:
                after["link"] = None
        else:
            title = quote(after["title"], safe="")
            after["link"] = f"/pages/plp/plp?title={title}&propIds={attribute_id}-{ids[banner]}"
            state = "UNCHANGED" if after == before else "CHANGED"
        result.append({"zone": zone, "banner": banner, "state": state, "before": before, "after": after})
    return result


def _product(matches, reasons):
    if len(matches) != 1:
        reasons.append("AMBIGUOUS_PRODUCT" if matches else "PRODUCT_NOT_FOUND")
        return None, None, None
    product = matches[0]
    status = product.get("status")
    if status not in ("销售中", "仓库中"):
        status = None
        reasons.append("PRODUCT_STATUS_UNKNOWN")
    elif status == "仓库中":
        reasons.append("PRODUCT_IN_WAREHOUSE")
    banners = product.get("banners")
    if banners is None:
        reasons.append("ORIGINAL_BANNERS_UNKNOWN")
    else:
        banners = [promotion_text(tag, "banners") for tag in sequence(banners, "banners", limit=10000)]
    current = _price(product.get("current_price"))
    if current is None:
        reasons.append("INVALID_CURRENT_PRICE")
    return status, banners, current


def sale_preview(body, snapshot):
    fields(body, "sale", ("activity_banner", "sale_banner", "targets", "groups", "navigation"))
    fields(snapshot, "snapshot", ("products", "values", "navigation"), ("attribute_id",))
    activity = promotion_text(body["activity_banner"], "activity_banner")
    sale = promotion_text(body["sale_banner"], "sale_banner")
    groups = _groups(body["groups"])
    original = _menus(snapshot["navigation"], existing=True)
    group_tags = {key[0] for key in groups} | set(groups.values()) | {banner for _, banner in original}
    if activity in group_tags or sale in group_tags:
        raise PreviewError("SALE_GROUP_ROLE_CONFLICT", "groups")
    ids, conflicts = _attribute_values(snapshot["values"])
    attribute_id = snapshot.get("attribute_id")
    products = defaultdict(list)
    for product in sequence(snapshot["products"], "snapshot.products", limit=10000):
        fields(product, "snapshot.products", ("plu",), ("status", "banners", "current_price"))
        products[promotion_plu(product["plu"], "snapshot.products.plu")].append(product)
    targets, counts, seen_rows = [], Counter(), set()
    for target in sequence(body["targets"], "targets", limit=10000, minimum=1):
        fields(target, "targets", ("source_row", "plu", "zone", "gender", "category"), ("target_price",))
        number = source_row(target["source_row"], "source_row")
        if number in seen_rows:
            raise PreviewError("DUPLICATE_SOURCE_ROW", "source_row")
        seen_rows.add(number)
        code = promotion_plu(target["plu"], f"targets[{number}].plu")
        counts[code] += 1
        targets.append((number, code, _group_key(target), _price(target.get("target_price"))))

    rows, issues, expected = [], [], {}
    zones = _existing_zones(original, attribute_id, ids, issues)
    group_tags.update(zones)
    for number, code, key, target_price in targets:
        zone, gender, category = key
        child = groups.get(key)
        reasons = []
        if counts[code] > 1:
            reasons.append("DUPLICATE_PRODUCT")
            status = before = current_price = None
        else:
            status, before, current_price = _product(products.get(code, []), reasons)
        if child is None:
            reasons.append("SALE_GROUP_MISSING")
        else:
            expected[zone, zone] = expected[zone, child] = None
        tags = [activity, zone, child, sale]
        if not _valid_id(attribute_id):
            reasons.append("BANNER_ATTRIBUTE_ID_MISSING")
        merged = list(dict.fromkeys([*(before or ()), *tags]))
        unresolved = [tag for tag in merged if tag and tag not in ids]
        misplaced = [tag for tag in merged if tag in group_tags and tag not in (zone, child)]
        issues.extend({"source_row": number, "plu": code, "banner": tag,
                       "reason": "BANNER_GROUP_CONFLICT"} for tag in misplaced)
        if target_price is None:
            reasons.append("INVALID_TARGET_PRICE")
        after, state = None, "BLOCKED"
        if not reasons and not unresolved and not misplaced:
            after = merged
            state = "UNCHANGED" if before == after and current_price == target_price else "CHANGED"
        issues.extend({"source_row": number, "plu": code, "reason": reason} for reason in reasons)
        issues.extend({"source_row": number, "plu": code, "banner": tag,
                       "reason": conflicts.get(tag, "BANNER_VALUE_MISSING")} for tag in unresolved)
        rows.append({"source_row": number, "plu": code, "state": state, "zone": zone, "gender": gender,
                     "category": category, "subcategory": child, "product_status": status,
                     "before_banners": before, "after_banners": after,
                     "current_price": current_price, "target_price": target_price})
    requested = _menus(body["navigation"], existing=False)
    navigation = _navigation(expected, requested, original, zones, attribute_id, ids, conflicts, issues)
    return {"rows": rows, "navigation": navigation, "issues": issues}

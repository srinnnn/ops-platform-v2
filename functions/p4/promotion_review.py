"""Compare a confirmed activity snapshot with a separate merchant read-back."""

import json
import re
from collections import defaultdict
from datetime import datetime
from decimal import Decimal
from urllib.parse import quote


def _text(value):
    return type(value) is str and bool(value) and value == value.strip() and value.isprintable()


def _codes(values, *, allow_empty=False):
    if (type(values) is not list or len(values) > 10_000 or not values and not allow_empty
            or any(not _text(code) or len(code) > 64 or any(c.isspace() for c in code) for code in values)
            or len(set(values)) != len(values)):
        raise ValueError
    return set(values)


def _product_delta(title, approved, observed):
    """Only scoped, syntactically valid catalogue codes may appear in operator messages."""
    lines = []
    for label, codes in (("缺少", approved - observed), ("多出", observed - approved)):
        if codes:
            display = [s if re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", s) else "编码格式异常" for s in sorted(codes)]
            lines.extend(f"{title}{label}商品 " + "、".join(display[i:i+10]) for i in range(0, len(display), 10))
    return lines


def _index(rows, key):
    if type(rows) is not list or not 1 <= len(rows) <= 20_000:
        raise ValueError
    indexed = {}
    for row in rows:
        if type(row) is not dict or not _text(row[key]) or row[key] in indexed:
            raise ValueError
        indexed[row[key]] = row
    return indexed


def _amount(value):
    if type(value) is not str or not re.fullmatch(r"[0-9]{1,12}(?:\.[0-9]{1,2})?", value) or Decimal(value) <= 0:
        raise ValueError
    return Decimal(value)


def _window(period):
    if type(period) is not dict or set(period) != {"start", "end"}:
        raise ValueError
    start, end = period["start"], period["end"]
    pattern = r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?\+08:00"
    if any(not _text(v) or not re.fullmatch(pattern, v) for v in (start, end)):
        raise ValueError
    finish = datetime.fromisoformat(end)
    if datetime.fromisoformat(start) >= finish:
        raise ValueError
    return finish


def _rules(snapshot):
    rules = snapshot["rules"]
    ordinary = snapshot["kind"] == "COUPON"
    if (type(rules) is not dict or rules["distribution"] != "PRIVATE_QR" or rules["scope"] != "ALL_SKUS"
            or rules.get("excluded", []) != []
            or rules.get("replace_activity", snapshot["activity_id"]) != snapshot["activity_id"]):
        raise ValueError
    policy = rules["policy"]
    if (type(policy) is not dict or policy["stacking"] is not False or policy["cap"] is not None
            or any(policy[k] != "ALL" for k in ("audience", "stores", "payment"))):
        raise ValueError
    if (_window(rules["claim"]) > _window(rules["use"])
            or type(rules["quantity"]) is not int or type(rules["per_person"]) is not int
            or not 1 <= rules["per_person"] <= rules["quantity"] <= 10_000_000):
        raise ValueError
    if (rules["benefit"] not in ("DISCOUNT", "REDUCTION") or rules["unit"] not in ("AMOUNT", "COUNT")
            or type(rules["tiers"]) is not list or not 1 <= len(rules["tiers"]) <= 10_000):
        raise ValueError
    if ordinary and (rules["channel"] not in ("MINI_PROGRAM", "OFFLINE")
                     or rules["unit"] != "AMOUNT" or len(rules["tiers"]) != 1):
        raise ValueError
    previous = 0
    for tier in rules["tiers"]:
        value = _amount(tier["value"])
        threshold = tier["threshold"]
        if rules["unit"] == "AMOUNT":
            threshold = _amount(threshold)
            if rules["benefit"] == "REDUCTION" and value > threshold:
                raise ValueError
        elif type(threshold) is not int:
            raise ValueError
        if threshold <= previous or (rules["benefit"] == "DISCOUNT" and value >= 10):
            raise ValueError
        previous = threshold
    # Also compare additional approved restrictions, distinguishing booleans and integers.
    return json.dumps(rules, sort_keys=True, allow_nan=False)


def _attributes(snapshot):
    pairs = _index(snapshot["values"], "name")
    ids = {name: row["id"] for name, row in pairs.items()}
    if (any(not re.fullmatch(r"[1-9][0-9]{0,63}", value) for value in [snapshot["attribute_id"], *ids.values()])
            or len(set(ids.values())) != len(ids)):
        raise ValueError
    return ids


def _sale(expected, actual, codes):
    differences = []
    ids = _attributes(expected)
    if actual["attribute_id"] != expected["attribute_id"] or _attributes(actual) != ids:
        return ["专区属性或标签编号有变化，请核对当前店铺的属性。"]
    planned, found = (_index(s["products"], "plu") for s in (expected, actual))
    menus, links = (_index(s["navigation"], "banner") for s in (expected, actual))
    if set(planned) != codes or set(found) != codes:
        return ["专区商品明细与确认清单不一致，请核对缺失或多出的商品。"]
    if menus.keys() != links.keys():
        return ["分区或小类导航有增减，请核对导航清单。"]

    landing = defaultdict(set)
    wrong_prices, wrong_tags = [], []
    for code, plan in planned.items():
        product = found[code]
        if "status" in product and product["status"] != "销售中":
            return ["专区有商品不在销售中，请核对商品状态。"]
        if _amount(product["current_price"]) != _amount(plan["current_price"]):
            wrong_prices.append(f"商品 {code} 售价不一致，确认价 {plan['current_price']} 元，读回 {product['current_price']} 元。")
        tags = plan["banners"]
        if type(tags) is not list or len(set(tags)) != len(tags) or not set(tags) <= ids.keys():
            raise ValueError
        if tags != product["banners"]:
            wrong_tags.append(f"商品 {code} 标签与确认值不一致，请核对原标签和新增标签。")
        for tag in tags:
            if tag in menus:
                landing[tag].add(code)
        # Each approved product belongs to one zone and one child of that zone.
        group = menus.keys() & tags
        parents = {menus[tag]["zone"] for tag in group}
        if len(group) != 2 or len(parents) != 1 or not parents <= group:
            raise ValueError
    differences.extend(wrong_prices)
    differences.extend(wrong_tags)

    for banner, menu in menus.items():
        link = links[banner]
        if not _text(menu["title"]) or not _text(menu["image_ref"]) or type(menu["visible"]) is not bool:
            raise ValueError
        canonical = (f'/pages/plp/plp?title={quote(menu["title"], safe="")}'
                     f'&propIds={expected["attribute_id"]}-{ids[banner]}')
        if (menu["link"] != canonical or link["visible"] is not menu["visible"]
                or any(menu[k] != link[k] for k in ("zone", "title", "image_ref", "link"))):
            differences.append("导航分区、标题、图片、链接或显示设置不一致，请核对对应菜单。")
            break
        if not landing[banner] or _codes(link["landing_codes"]) != landing[banner]:
            differences.append("导航落地商品与确认范围不符，请核对分区和小类。")
            break
    return differences


def _receipt_matches(record, expected, batch_id):
    return (type(record) is dict and set(record) == {"store_id", "activity_id", "batch_id", "status", "codes"}
            and record["status"] == "success" and record["batch_id"] == batch_id
            and record["store_id"] == expected["store_id"] and record["activity_id"] == expected["activity_id"])


def _imports(expected, actual, codes):
    planned, batches, records = expected["import_codes"], expected["import_batches"], actual["imports"]
    sale = expected["kind"] == "SALE"
    steps = {"banners": "标签", "prices": "价格"} if sale else {"goods": "参活商品"}
    if any(type(group) is not dict or group.keys() != steps.keys() for group in (planned, batches, records)):
        return ["缺少本次导入的独立记录，请重新读取导入明细。"]
    if (not all(_text(ref) for ref in batches.values())
            or len(set(batches.values())) != len(steps) or expected["batch_id"] in batches.values()):
        return ["导入批次无法区分，请核对各次导入记录。"]
    differences = []
    for step, title in steps.items():
        approved = _codes(planned[step], allow_empty=sale)
        if not approved <= codes or (not sale and approved != codes):
            raise ValueError
        record = records[step]
        if not _receipt_matches(record, expected, batches[step]):
            differences.append(f"{title}导入尚未核实成功，请核对本次批次。")
        elif _codes(record["codes"], allow_empty=sale) != approved:
            differences.extend(_product_delta(title + "导入明细", approved, set(record["codes"])))
    return differences


def _qr_matches(expected, actual):
    qr = actual.get("qr")
    target = "/pages/coupon/claim?id=" + quote(expected["activity_id"], safe="")
    return (type(qr) is dict and set(qr) == {"id", "activity_id", "store_id", "distribution", "target"}
            and _text(expected["qr_id"]) and qr["id"] == expected["qr_id"]
            and qr["store_id"] == expected["store_id"] and qr["activity_id"] == expected["activity_id"]
            and qr["distribution"] == "PRIVATE_QR" and qr["target"] == target)


def review_promotion(expected: dict, actual: dict) -> list[str]:
    """Return only operator-safe findings. Empty means all required evidence agreed."""
    try:
        if (type(expected) is not dict or type(actual) is not dict
                or expected["kind"] not in ("COUPON", "LADDER", "SALE")):
            raise ValueError
        keys = ("store_id", "activity_id", "batch_id", "version", "name", "kind")
        if any(not _text(expected[k]) or expected[k] != actual[k] for k in keys):
            return ["店铺、活动、版本或批次不一致，请重新读取本次活动。"]
        result = actual["import_result"]
        if not _receipt_matches(result, expected, expected["batch_id"]):
            return ["本次导入尚未核实成功，请核对店铺、活动和导入记录。"]
        codes = _codes(expected["codes"])
        delta = _product_delta("导入结果", codes, _codes(result["codes"], allow_empty=True))
        delta.extend(_product_delta("商城实际清单", codes, _codes(actual["codes"], allow_empty=True)))
        if delta:
            return delta
        differences = _imports(expected, actual, codes)
        if expected["kind"] == "SALE":
            return differences + _sale(expected, actual, codes)
        if _rules(expected) != _rules(actual):
            differences.append("优惠规则与确认值不一致，请核对领用时间、发放限制和优惠档位。")
        if not _qr_matches(expected, actual):
            differences.append("尚未核实非公开领券码，请核对领券方式和领取页面。")
        return differences
    except (KeyError, TypeError, ValueError, RecursionError, OverflowError):
        return ["复查资料不完整或格式有误，请重新读取活动详情和导入明细。"]

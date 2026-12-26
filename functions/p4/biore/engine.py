"""Server-side comparisons against the frozen workbook, never collector verdicts."""
from collections import Counter
from datetime import timedelta
from decimal import Decimal, ROUND_HALF_UP
import re
from unicodedata import normalize

from fastapi import HTTPException

from .domain import Capture, LABELS, OMS_CODE, OMS_SHOP, SELLER_SHOP, money

CENT = Decimal("0.01")


def _index(items, expected):
    by_key = {(p.item_id, p.sku_id): p for p in items}
    if len(by_key) != len(items) or by_key.keys() != expected:
        raise HTTPException(422, "CAPTURE_INCOMPLETE：请核对商品及 SKU，不能重复、遗漏或混入其他商品")
    return by_key


def check_capture(plan, capture: Capture):
    seller, oms = capture.qianniu, capture.oms
    if not seller.complete or not oms.complete:
        raise HTTPException(422, "CAPTURE_INCOMPLETE：请在原单完成两个渠道的采集")
    if (seller.shop_name, oms.shop_name, oms.shop_code) != (SELLER_SHOP, OMS_SHOP, OMS_CODE):
        raise HTTPException(422, "WRONG_SHOP：请核对千牛与 OMS 店铺")
    keys = {(e["item_id"], e["sku_id"]) for e in plan["entries"]}
    return _index(seller.items, keys), _index(oms.items, keys)


def _result(status, reason, **detail):
    return {"status": status, "reason": reason, **detail}


def _compare(expected, actual, label, tolerance=Decimal(0)):
    if expected is None or actual is None:
        return _result("UNKNOWN", f"缺少{label}或表内标准，请核对相应金额")
    delta = actual - expected
    ok = abs(delta) <= tolerance and actual >= 0
    return _result("PASS" if ok else "FAIL", label + ("符合标准" if ok else "与标准不符"),
                   expected=str(expected), actual=str(actual), difference=str(delta))


def _calculation(entry):
    price = money(entry["price"])
    target = money(entry["final_price"])
    if price is None or target is None:
        return _result("UNKNOWN", "请核对表内活动价和到手价")
    discounts = [money(entry[k]).quantize(CENT, rounding=ROUND_HALF_UP)
                 for k in ("official_discount", "coupon", "item_discount")]
    return _compare(target.quantize(CENT, rounding=ROUND_HALF_UP),
                    (price - sum(discounts)).quantize(CENT, rounding=ROUND_HALF_UP), "独立验算金额")


def _stock(coupon):
    remaining = coupon.remaining
    if coupon.total is not None and coupon.claimed is not None:
        balance = coupon.total - coupon.claimed
        remaining = balance if balance >= 0 and remaining in (None, balance) else None
    if coupon.ended is not False or remaining is None:
        color = "GRAY"
    elif remaining == 0:
        color = "RED"
    elif remaining <= 100:
        color = "YELLOW"
    else:
        color = "GREEN"
    return {"coupon_id": coupon.coupon_id, "remaining": remaining, "color": color}


def _coupons(entry, coupons):
    price, expected = money(entry["price"]), money(entry["coupon"])
    if coupons is None or len({c.coupon_id for c in coupons}) != len(coupons) or price is None:
        return (_result("UNKNOWN", "请核对活动价、券清单和券编号"),
                _result("UNKNOWN", "缺少可靠的券量证据", color="GRAY"))
    eligible, stocks = [], []
    missing = False
    for coupon in coupons:
        amount, threshold = money(coupon.amount), money(coupon.threshold)
        if coupon.ended is True:
            stocks.append(_stock(coupon))
            continue
        if amount is None or threshold is None or coupon.ended is None:
            missing = True
            stocks.append({"coupon_id": coupon.coupon_id, "remaining": None, "color": "GRAY"})
        elif threshold <= price:
            eligible.append(amount)
            stocks.append(_stock(coupon))
    config = (_result("UNKNOWN", "请核对券面额、门槛与有效状态") if missing else
              _compare(expected, max(eligible, default=Decimal(0)), "适用券最高面额"))
    if not stocks:
        if expected == 0:
            return config, _result("NOT_APPLICABLE", "本期无适用券")
        return config, _result("UNKNOWN", "未找到适用券，请核对门槛", color="GRAY")
    priority = ["RED", "YELLOW", "GRAY", "GREEN"]
    color = min((s["color"] for s in stocks), key=priority.index)
    status, message = {
        "RED": ("FAIL", "券已领完"), "YELLOW": ("FAIL", "券量不足或等于 100 张"),
        "GRAY": ("UNKNOWN", "券已结束或余量不明"), "GREEN": ("PASS", "券量充足"),
    }[color]
    return config, _result(status, message, color=color, coupons=stocks)


def _name(value):
    return re.sub(r"\s+", "", normalize("NFKC", value)).casefold()


def _gift_check(text, actual):
    if actual is None:
        return _result("UNKNOWN", "赠品清单未读全，请核对采集记录")
    expected = {}
    if text and text != "无":
        for part in re.split(r"[+＋、;；\n]", text):
            part = _name(part)
            match = re.fullmatch(r"(.+?)[*×](\d+)(?:份|件|个)?", part)
            name = match[1] if match else part
            if not name or name in expected or re.search("随机|任选|限量|满[0-9]|预售|会员", name):
                return _result("UNKNOWN", "请核实赠品名称、数量与适用条件")
            if match and (len(match[2]) > 9 or not match[2].strip("0")):
                return _result("UNKNOWN", "请核实每单赠送数量")
            expected[name] = int(match[2]) if match else None
    observed = {_name(g.name): g.quantity for g in actual}
    if len(observed) != len(actual) or "" in observed:
        return _result("UNKNOWN", "赠品名称不能唯一对应，请核对规格")
    if expected.keys() != observed.keys():
        return _result("FAIL", "赠品名称或规格不一致", expected=text, actual=list(observed))
    for name, quantity in expected.items():
        if quantity is not None:
            if observed[name] is None:
                return _result("UNKNOWN", "缺少每单赠送数量，请核对配送规则")
            if observed[name] != quantity:
                return _result("FAIL", "每单赠送数量不一致", expected=quantity, actual=observed[name])
    return _result("PASS", "赠品名称及明确要求的数量一致")


def _unconditional(rule):
    return (rule.active is True and money(rule.threshold) == 0 and rule.presale is False
            and rule.audience == "all" and rule.memo == "" and bool(rule.gifts))


def _fixed(entry, gifts, direct):
    if not entry["sku_id"]:
        return _result("UNKNOWN", "未提供 SKU，请核实固定赠品对应的规格")
    standard = entry["fixed_gift"]
    seller = _gift_check(standard, gifts)
    if not direct or gifts is None:
        return seller
    if len(direct) != 1:
        return _result("UNKNOWN", "多条 OMS 固定赠品规则对应同一 SKU，请核对")
    other = _gift_check(standard, direct[0].gifts)
    if not gifts:
        return {**other, "source": "OMS"}
    if seller["status"] == "PASS" and other["status"] != "PASS":
        return {**other, "source": "OMS"}
    return seller


def _order_rule(raw, matches):
    if not matches:
        return _result("UNKNOWN", "未找到对应的 OMS 加赠，请核对赠品名称和适用范围")
    threshold = re.search(r"满\s*(\d+(?:\.\d+)?)", raw)
    if threshold:
        tier = [r for r in matches if money(r.threshold) == money(threshold[1])]
        matches = tier or matches
    if len(matches) != 1:
        return _result("UNKNOWN", "同一标准对应多个活动，请核对适用范围和叠加条件",
                       candidates=[r.activity_code for r in matches])
    rule = matches[0]
    detail = {"activity_code": rule.activity_code, "actual": rule.model_dump(exclude_none=True)}
    if rule.active is False:
        return _result("UNKNOWN", "活动未生效或已结束，请核对本期有效活动", **detail)
    if threshold:
        detail["expected"] = threshold[1]
        if money(rule.threshold) is not None and money(rule.threshold) != money(threshold[1]):
            return _result("UNKNOWN", "OMS 满额门槛与表内金额不一致，请核对活动档位", **detail)
    simple = re.fullmatch(r"(?:买即赠|加赠|赠送|赠|送)\s*(.+)", raw)
    if simple and not re.search("满|预售|会员|备注|人群|叠加", raw) and _unconditional(rule) and not rule.sku_id:
        return {**detail, **_gift_check(simple[1], rule.gifts)}
    return _result("UNKNOWN", "请核对加赠门槛、时间、备注、预售或人群条件", **detail)


def _order_checks(plan, candidates, missing):
    # A condition or missing field can never serve as proof of a fixed SKU gift.
    if missing:
        yield _result("UNKNOWN", "部分商品缺少 OMS 规则清单，请核对采集范围")
    rules = plan["order_rules"]
    used = set()
    found = False
    for source in rules:
        raw = source["raw"].strip()
        if not re.search(r"赠|送|满|备注|会员|预售", raw) or raw in ("赠品", "加赠规则", "赠品规则"):
            continue
        found = True
        normalized = _name(raw)
        matches = {key: r for key, r in candidates.items()
                   if any(_name(g.name) and _name(g.name) in normalized for g in r.gifts or [])}
        verdict = _order_rule(raw, list(matches.values()))
        used.update(k for k, r in matches.items() if r.activity_code == verdict.get("activity_code"))
        yield {**verdict, "standard": source}
    if not found and not plan["mapping"]["no_order_gift"]:
        yield _result("UNKNOWN", "缺少可识别的加赠规则，请核对来源工作表")
    for key, rule in candidates.items():
        if key not in used:
            why = "活动未生效或已结束" if rule.active is False else "请核对额外加赠、适用范围和叠加条件"
            yield _result("UNKNOWN", why, activity_code=rule.activity_code, actual=rule.model_dump(exclude_none=True))


def evaluate(plan, capture: Capture, received_at):
    seller, oms = check_capture(plan, capture)
    fresh = -timedelta(seconds=30) <= received_at - capture.captured_at <= timedelta(minutes=15)
    results, candidates = [], {}
    missing = False
    for entry in plan["entries"]:
        key = entry["item_id"], entry["sku_id"]
        product, rules = seller[key], oms[key].rules
        direct = []
        missing |= rules is None
        for rule in rules or []:
            if _unconditional(rule) and rule.sku_id and rule.sku_id == entry["sku_id"]:
                direct.append(rule)
            else:
                candidates[rule.model_dump_json()] = rule
        coupon, stock = _coupons(entry, product.coupons)
        price = (_compare(money(entry["final_price"]), money(product.common_coupon_price),
                          "当前普惠券后价", Decimal(10)) if entry["sku_id"] else
                 _result("UNKNOWN", "缺少 SKU，请核对普惠券后价对应的规格"))
        for category, check in (
            ("calculation", _calculation(entry)), ("coupon", coupon), ("stock", stock),
            ("fixed_gift", _fixed(entry, product.gifts, direct)), ("price", price),
        ):
            results.append({"result_id": f"{entry['row']}-{category}", "category": category,
                            "item_id": key[0], "sku_id": key[1], **check})
    for index, check in enumerate(_order_checks(plan, candidates, missing), 1):
        results.append({"result_id": f"order-{index}", "category": "order_gift", **check})
    if not fresh:
        for row in results:
            if row["category"] != "calculation":
                row.update(_result("UNKNOWN", "采集时间异常或已超过 15 分钟，请核对本轮证据"))
            if row["category"] == "stock":
                row["color"] = "GRAY"
                for coupon in row.get("coupons", []):
                    coupon["color"] = "GRAY"
    summary = {key: dict(Counter(r["status"] for r in results if r["category"] == key)) for key in LABELS}
    return results, summary

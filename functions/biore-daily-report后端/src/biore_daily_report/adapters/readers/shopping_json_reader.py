"""Strict, fail-closed I4 fast path. Fixed validated principals, never arbitrary fees."""

from __future__ import annotations

import json
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import yaml
from openpyxl import Workbook

from ...core.models import ChildOrderRecord
from .parent_order_reader import REQUIRED_HEADERS


def _decimal(value: Any) -> Decimal:
    result = Decimal(str(value).replace(",", ""))
    if not result.is_finite() or result < 0:
        raise ValueError("购物金数值无效")
    return result


def normalize_shopping_json(
    source: Path,
    target: Path,
    day: date,
    children: list[ChildOrderRecord],
    rules_path: Path,
) -> dict[str, Any]:
    rules = yaml.safe_load(rules_path.read_text(encoding="utf-8"))
    raw = json.loads(source.read_text(encoding="utf-8"), parse_float=Decimal)
    if raw.get("report_date") != day.isoformat() or raw.get("shop_id") != rules["shop_id"]:
        raise ValueError("购物金店铺或报告日不符")
    pages, details = raw["pages"], raw["details"]
    if not pages or len(pages) > rules["max_pages"]:
        raise ValueError("购物金分页缺失或超限")
    orders: dict[str, Any] = {}
    total = None
    begin = int(datetime.fromisoformat(day.isoformat() + "T00:00:00+08:00").timestamp() * 1000)
    for index, response in enumerate(pages, start=1):
        url = urlsplit(response["url"])
        if (
            url.scheme != "https"
            or url.hostname != "trade.taobao.com"
            or (url.path != rules["query_path"] or url.username or url.password)
        ):
            raise ValueError("购物金查询来源不符")
        data = json.loads(response["body"], parse_float=Decimal)
        query, page = data["query"], data["page"]
        form = parse_qs(response["request_body"], keep_blank_values=True)
        expected = {
            "payDateBegin": str(begin),
            "payDateEnd": str(begin + 86400000 - 1),
            "dateBegin": "0",
            "dateEnd": "0",
            "itemTitle": rules["title_keyword"],
            "pageNum": str(index),
        }
        if data.get("error") or any(form.get(k) != [v] for k, v in expected.items()):
            raise ValueError("购物金查询条件不完整")
        if any(str(query.get(k)) != v for k, v in expected.items()):
            raise ValueError("购物金响应日期或筛选回显不符")
        if page["currentPage"] != index or page["totalPage"] != len(pages):
            raise ValueError("购物金分页不完整")
        if total is not None and total != page["totalNumber"]:
            raise ValueError("购物金查询期间总数变化")
        total = page["totalNumber"]
        for order in data["mainOrders"]:
            key = order["id"]
            if not isinstance(key, str) or not key.isdecimal() or key in orders:
                raise ValueError("购物金订单编号无损性或唯一性不符")
            orders[key] = order
    if len(orders) != total or len(details) != total:
        raise ValueError("购物金记录总数或详情数量不符")
    child_groups: dict[str, list[ChildOrderRecord]] = {}
    for child in children:
        if (
            child.product_id == rules["product_id"]
            or rules["title_keyword"] in child.product_title
            or child.merchant_code in rules["variants"]
        ):
            child_groups.setdefault(child.parent_order_id, []).append(child)
    if set(child_groups) != set(orders):
        raise ValueError("购物金订单集合与I3不一致，必须回退导出")
    detail_map = {}
    for response in details:
        url = urlsplit(response["url"])
        parsed = json.loads(response["body"], parse_float=Decimal)
        detail = (parsed.get("content") or parsed)["mainOrder"]
        key = detail["id"]
        if (
            url.scheme != "https"
            or url.hostname != "trade.taobao.com"
            or url.path != rules["detail_path"]
            or url.username
            or url.password
            or parse_qs(url.query).get("bizOrderId") != [key]
            or key in detail_map
        ):
            raise ValueError("购物金详情来源或唯一性不符")
        if str(detail["seller"]["id"]) != rules["shop_id"]:
            raise ValueError("购物金详情店铺不符")
        detail_map[key] = detail
    if set(detail_map) != set(orders):
        raise ValueError("购物金详情集合不符")
    rows = []
    for key, order in orders.items():
        subs, group, detail = order["subOrders"], child_groups[key], detail_map[key]
        if (
            order["statusInfo"]["text"] != "充值成功"
            or len(subs) != 1
            or len(group) != 1
            or detail["statusInfo"]["text"] != "订单状态: 充值成功"
        ):
            raise ValueError("购物金订单状态或结构未验证")
        child, sub = group[0], subs[0]
        info = sub["itemInfo"]
        codes = [x["value"] for x in info["extra"] if x.get("name") == "商家编码"]
        faces = [x["value"] for x in info["skuText"] if x.get("name") == "面值"]
        rule = rules["variants"].get(child.merchant_code)
        if (
            not rule
            or codes != [child.merchant_code]
            or faces != [rule["face"]]
            or child.product_id != rules["product_id"]
            or child.quantity != 1
            or _decimal(sub["quantity"]) != 1
        ):
            raise ValueError("购物金规格或数量未验证")
        fields = [
            cell["value"]
            for line in detail["orderInfo"]["lines"]
            for cell in line["content"]
            if isinstance(cell.get("value"), dict)
        ]
        payments = [x["value"] for x in fields if x.get("name") == "付款时间:"]
        ids = [x["value"] for x in fields if x.get("name") == "订单编号:"]
        if len(payments) != 1 or ids != [key]:
            raise ValueError("购物金详情付款时间缺失")
        paid = datetime.fromisoformat(payments[0])
        principal = Decimal(rule["principal"])
        detail_subs = detail["subOrders"]
        if (
            paid.date() != day
            or paid != child.payment_time
            or _decimal(order["payInfo"]["actualFee"]) != principal
            or _decimal(sub["priceInfo"]["realTotal"]) != principal
            or child.buyer_payable_amount != principal
            or len(detail_subs) != 1
            or _decimal(detail_subs[0]["quantity"]) != 1
        ):
            raise ValueError("购物金金额、件数或付款时间不符")
        detail_codes = [
            x["value"] for x in detail_subs[0]["itemInfo"]["extra"] if x.get("name") == "商家编码"
        ]
        detail_faces = [
            x["value"]["value"]
            for line in detail_subs[0]["itemInfo"]["skuText"]
            for x in line["content"]
            if x.get("type") == "namevalue"
        ]
        if detail_codes != codes or detail_faces != faces:
            raise ValueError("购物金详情规格不符")
        rows.append([key, str(principal), "充值成功", paid, 1, f"购物金充值本金：{principal}", ""])
    workbook = Workbook()
    sheet = workbook.active
    assert sheet is not None
    sheet.append(REQUIRED_HEADERS)
    for row in rows:
        sheet.append(row)
    meta = workbook.create_sheet("_i4_json_evidence")
    meta.append(["validated-json-v1", day.isoformat(), len(rows)])
    meta.sheet_state = "hidden"
    workbook.save(target)
    workbook.close()
    return {"orders": len(rows), "mode": "validated_json", "rules_version": rules["version"]}

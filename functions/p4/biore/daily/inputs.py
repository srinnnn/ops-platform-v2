"""Read only saved XLSX values, with the same package guards as the review service."""
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal
import re

from fastapi import HTTPException

from ..workbooks import _workbook, _text


def number(value, label, *, count=False):
    text = str(value).strip().removeprefix("¥").strip()
    if not re.fullmatch(r"(?:\d{1,16}|\d{1,3}(?:,\d{3}){1,4})(?:\.\d{1,10})?", text):
        raise HTTPException(422, f"{label}不是有效的非负数，请核对原表")
    result = Decimal(text.replace(",", ""))
    if count and result != int(result):
        raise HTTPException(422, f"{label}应为整数，请核对原表")
    return result


def day(value):
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    text = str(value).strip().replace("/", "-")
    for fmt in ("%Y-%m-%d", "%Y%m%d", "%Y-%m-%d %H:%M:%S"):
        try:
            return datetime.strptime(text, fmt).date()
        except ValueError:
            continue
    raise HTTPException(422, "日期无效，请使用年-月-日格式")


@dataclass
class Inputs:
    report_date: date
    store: list = field(default_factory=list)
    products: list = field(default_factory=list)
    children: list = field(default_factory=list)
    parents: list = field(default_factory=list)
    mappings: list = field(default_factory=list)
    excluded: set = field(default_factory=set)
    sources: list = field(default_factory=list)


STORE_FIELDS = ("访客数", "浏览量", "支付金额", "支付买家数", "支付子订单数", "支付件数", "支付父订单数",
                "关注店铺人数", "会员总数", "新增会员数", "活跃会员数", "会员成交金额", "会员成交人数",
                "加购人数", "加购件数", "商品收藏买家数", "PC端访客数", "无线端访客数", "PC端浏览量", "无线端浏览量",
                "支付转化率", "客单价")
# The compact daily export uses 日期 / 订单金额. The store export can span several days.
CONTRACTS = {
    "子订单编号": ("children", "订单付款时间", ("子订单编号", "主订单编号", "商家编码", "商品ID", "购买数量", "买家应付货款")),
    "订单编号": ("parents", "订单付款时间", ("订单编号", "买家实付金额", "宝贝总数量", "购物金信息")),
    "商品ID": ("products", "统计日期", ("商品ID", "商品名称", "支付件数", "支付金额", "成功退款金额")),
}
OPTIONAL = {
    "children": ("商品标题", "商品价格"),
    "products": ("商品访客数", "商品浏览量", "商品详情页跳出率", "商品收藏人数", "商品加购件数", "商品支付转化率"),
}
TEXT = {"商品ID", "商品名称", "商家编码", "订单编号", "主订单编号", "子订单编号", "商品标题", "购物金信息"}
AMOUNTS = {"买家应付货款", "买家实付金额", "支付金额", "成功退款金额", "会员成交金额", "客单价", "商品价格"}


def _read_sheet(inputs, sheet, name):
    rows = sheet.iter_rows()
    for line in range(1, 6):
        headers = [_text(c).strip() for c in next(rows, ())]
        if any(key in headers for key in ("统计日期", "日期", "订单付款时间")):
            break
    if "订单金额" in headers and "支付金额" not in headers:
        headers[headers.index("订单金额")] = "支付金额"
    columns = {v: i for i, v in enumerate(headers) if v}
    if len(columns) != sum(bool(v) for v in headers):
        raise HTTPException(422, f"{name} 表头重复，请核对列名")
    kind, date_key, required = next((rule for key, rule in CONTRACTS.items() if key in columns),
                                    ("store", "统计日期" if "统计日期" in columns else "日期", ("访客数", "支付金额")))
    missing = [key for key in (date_key, *required) if key not in columns]
    if missing:
        raise HTTPException(422, f"{name} 缺少表头 {', '.join(missing)}，请上传对应日表")
    target = getattr(inputs, kind)
    start = len(target)
    keys = STORE_FIELDS if kind == "store" else required + OPTIONAL.get(kind, ())
    for index, cells in enumerate(rows, line + 1):
        if index > 100_000:
            raise HTTPException(413, f"{name} 行数过多，请仅保留报告日数据")
        if not any(c.value is not None for c in cells):
            continue

        def value(key):
            pos = columns.get(key)
            return _text(cells[pos]).strip() if pos is not None and pos < len(cells) else ""

        if day(value(date_key)) != inputs.report_date:
            if kind == "store" and date_key == "统计日期":
                continue
            raise HTTPException(422, f"{name} 第 {index} 行日期与报告日不符，请核对后上传")
        row = {}
        for key in keys:
            raw = value(key)
            if not raw and key == "购物金信息":
                row[key] = ""
            elif not raw and key in required:
                raise HTTPException(422, f"{name} 第 {index} 行缺少{key}，请补齐并保存")
            elif raw in ("", "-", "--") and key not in required:
                continue
            elif key in TEXT:
                row[key] = raw
            elif key.endswith("率"):
                rate = number(raw.removesuffix("%"), f"{name} 第 {index} 行{key}")
                row[key] = rate / 100 if raw.endswith("%") or rate > 1 else rate
            else:
                row[key] = number(raw, f"{name} 第 {index} 行{key}", count=key not in AMOUNTS)
        target.append(row)
    if len(target) == start:
        raise HTTPException(422, f"{name} 未找到报告日数据，请核对日期")
    if date_key == "统计日期" and kind == "store" and len(target) - start != 1:
        raise HTTPException(422, f"{name} 报告日重复，请核对店铺数据")
    return len(target) - start


def _read_mapping(inputs, sheet):
    if inputs.mappings:
        raise HTTPException(422, "请只选一份含数据源-单品计算的模板")
    for index, row in enumerate(sheet.iter_rows(min_col=3, max_col=11), 1):
        if index > 100_000:
            raise HTTPException(413, "模板行数过多，请精简后上传")
        primary, fallback, _, _, _, category, multiplier, divisor, barcode = (_text(c).strip() for c in row)
        if index <= 4 and primary:
            inputs.excluded.add(primary)
        if index < 7 or not (primary or fallback) or not category or not barcode:
            continue
        multiplier = number(multiplier or 1, "数量倍数")
        divisor = number(divisor or 1, "金额拆分系数")
        if not multiplier or not divisor:
            raise HTTPException(422, f"模板第 {index} 行数量倍数和金额拆分系数必须大于零")
        inputs.mappings.append((sorted({primary, fallback} - {""}), category, multiplier, divisor, barcode))
    if not inputs.mappings:
        raise HTTPException(422, "模板没有有效的商品映射，请检查数据源-单品计算")
    return len(inputs.mappings)


def read_inputs(report_date, uploads):
    inputs = Inputs(day(report_date))
    for name, data in uploads:
        with _workbook(data) as book:
            if "数据源-单品计算" in book:
                count = _read_mapping(inputs, book["数据源-单品计算"])
            else:
                sheet = book["data"] if "data" in book else book.worksheets[0]
                count = _read_sheet(inputs, sheet, name)
            inputs.sources.append({"name": name, "rows": count})
    if not inputs.store:
        raise HTTPException(422, "请同时上传包含日期、访客数和订单金额的店铺日表")
    for rows, key in ((inputs.parents, "订单编号"), (inputs.children, "子订单编号"), (inputs.products, "商品ID")):
        if len({r[key] for r in rows}) != len(rows):
            raise HTTPException(422, f"{key}重复，请检查是否重复上传")
    return inputs

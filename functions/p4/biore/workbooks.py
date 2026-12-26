"""Inspect only saved Excel values. Never execute workbook expressions."""
from contextlib import contextmanager
from io import BytesIO
import re
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

from fastapi import HTTPException
from openpyxl import load_workbook
from openpyxl.utils import get_column_letter

from .domain import Mapping, ROW_LIMIT, STANDARD_LIMIT, money

HEADERS = {
    "item_id": ("商品id", "宝贝id", "商品编号", "itemid"),
    "sku": ("skuid", "sku", "规格id", "商品skuid"),
    "price": ("活动价", "活动价格", "活动单价"),
    "final_price": ("到手价", "券后价", "预计到手价", "目标到手价"),
    "coupon": ("商品券", "优惠券", "券金额", "优惠券金额", "商品优惠券"),
    "official_discount": ("官方立减", "官方优惠"),
    "item_discount": ("单品立减", "单品优惠"),
    "fixed_gift": ("固定赠品", "商品赠品", "赠品", "买赠"),
}
REQUIRED = ("item_id", "sku", "price", "final_price", "coupon", "fixed_gift")


def _check_package(data):
    if len(data) > STANDARD_LIMIT:
        raise HTTPException(413, "请上传不超过 20 MiB 的机制表")
    with ZipFile(BytesIO(data)) as package:
        members = package.infolist()
        if len(members) > 2000 or sum(m.file_size for m in members) > 80 * 1024**2:
            raise HTTPException(413, "工作簿解压后超过 80 MiB 或文件数超过 2000，请精简后上传")
        names = set()
        for member in members:
            name = member.filename.casefold()
            if (name in names or member.flag_bits & 1 or member.compress_type not in (ZIP_STORED, ZIP_DEFLATED)
                    or ".." in name.split("/") or "\\" in name or name.startswith("/")
                    or name.endswith("vbaproject.bin")):
                raise ValueError
            names.add(name)
            if name.endswith((".xml", ".rels")):
                with package.open(member) as stream:
                    tail = b""
                    while block := stream.read(65536):
                        block = tail + block
                        if re.search(br"<!DOCTYPE|<!ENTITY|\x00", block, re.I):
                            raise ValueError
                        tail = block[-32:]
        if "xl/workbook.xml" not in names:
            raise ValueError


@contextmanager
def _workbook(data, *, formulas=False):
    try:
        if not formulas:
            _check_package(data)
        book = load_workbook(BytesIO(data), read_only=True, data_only=not formulas, keep_links=False)
        try:
            if not book.worksheets:
                raise ValueError
            for sheet in book.worksheets:
                sheet.reset_dimensions()
            yield book
        finally:
            book.close()
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(422, "工作簿格式异常，请检查后重新保存为 .xlsx") from exc


def _text(cell):
    if cell.value is None:
        return ""
    if isinstance(cell.value, int) and re.fullmatch(r"0{2,32}", cell.number_format or ""):
        return str(cell.value).zfill(len(cell.number_format))
    return str(cell.value)


def _suggest(row):
    headers = [re.sub(r"[\s_（）()元]", "", value.lower()) for value in row]
    columns = {}
    for field, aliases in HEADERS.items():
        hits = [index for index, label in enumerate(headers, 1) if label in aliases]
        if len(hits) == 1:
            columns[field + "_column"] = hits[0]
    return columns


def inspect_workbook(data):
    sheets = []
    with _workbook(data) as book:
        for sheet in book.worksheets:
            sample, best, header, last = [], {}, 1, 0
            for number, row in enumerate(sheet.rows, 1):
                if number > ROW_LIMIT + header:
                    raise HTTPException(413, f"工作表 {sheet.title} 超过 2000 行，请缩小范围")
                last = number
                if number <= 3:
                    values = [_text(cell) for cell in row]
                    sample.append(values)
                    columns = _suggest(values)
                    if len(columns) > len(best):
                        header, best = number, columns
            sheets.append({
                "name": sheet.title, "sample_rows": sample,
                "suggested_mapping": {"sheet": sheet.title, "header_row": header,
                                      "start_row": header + 1, "end_row": last, **best},
                "missing": [k for k in REQUIRED if k + "_column" not in best],
            })
    return {"sheets": sheets}


def _check_saved(cell, source, address):
    if cell.data_type == "e" or (source.data_type == "f" and cell.value is None):
        raise HTTPException(422, f"{address} 有错误或公式未保存结果，请在 Excel 中重新计算并保存")


def _entries(sheet, source, mapping):
    columns = mapping.columns
    header = next(source.iter_rows(min_row=mapping.header_row, max_row=mapping.header_row), ())
    available = {index for index, cell in enumerate(header, 1) if _text(cell).strip()}
    limits = dict(min_row=mapping.start_row, max_row=mapping.end_row, max_col=max(columns.values()))
    seen, entries = set(), []
    for number, (row, raw) in enumerate(zip(sheet.iter_rows(**limits), source.iter_rows(**limits), strict=True),
                                        mapping.start_row):
        values = {}
        for field, index in columns.items():
            cell = row[index - 1]
            _check_saved(cell, raw[index - 1], f"{get_column_letter(index)}{number}")
            values[field] = _text(cell).strip()
            if values[field]:
                available.add(index)
        if not any(values.values()):
            continue
        item_id, sku = values["item_id"], values.get("sku") or None
        if not re.fullmatch(r"[0-9]+", item_id) or not item_id.strip("0"):
            raise HTTPException(422, f"第 {number} 行商品 ID 缺失或无效，请核对原表与范围")
        if (item_id, sku) in seen:
            raise HTTPException(422, f"第 {number} 行商品与 SKU 重复，请核对范围")
        seen.add((item_id, sku))
        entry = {"row": number, "item_id": item_id, "sku_id": sku,
                 "fixed_gift": values.get("fixed_gift", "")}
        for field in ("price", "final_price", "coupon", "official_discount", "item_discount"):
            value = values.get(field)
            if value and money(value) is None:
                raise HTTPException(422, f"第 {number} 行金额无效，请检查所选列")
            # Only a confirmed absence or a genuinely empty discount cell is zero.
            entry[field] = (value or None) if field in ("price", "final_price") else (value or "0")
        entries.append(entry)
    if not available.issuperset(columns.values()):
        raise HTTPException(422, "所选列没有表头和数据，请核对列号或明确声明缺项")
    if not any(e["price"] or e["final_price"] for e in entries):
        raise HTTPException(422, "所选范围没有有效商品金额，请核对活动价或到手价列")
    return entries


def _rules(sheet, source):
    rules = []
    for number, (row, raw) in enumerate(zip(sheet.rows, source.rows, strict=True), 1):
        if number > ROW_LIMIT:
            raise HTTPException(413, "加赠表超过 2000 行，请精简后上传")
        for cell, original in zip(row, raw, strict=True):
            if original.value is not None:
                _check_saved(cell, original, original.coordinate)
                rules.append({"cell": original.coordinate, "raw": _text(cell)})
    return rules


def freeze_plan(data, mapping: Mapping):
    with _workbook(data) as book, _workbook(data, formulas=True) as source:
        available = {sheet.title for sheet in book.worksheets}
        rules = mapping.order_gift_sheet
        if mapping.sheet not in available or (rules and rules not in available):
            raise HTTPException(422, "请选择本次上传文件中的工作表")
        return {
            "mapping": mapping.model_dump(exclude_none=True),
            "entries": _entries(book[mapping.sheet], source[mapping.sheet], mapping),
            "gift_channel_mode": "rules_separate_v2",
            "order_rules": _rules(book[rules], source[rules]) if rules else [],
        }

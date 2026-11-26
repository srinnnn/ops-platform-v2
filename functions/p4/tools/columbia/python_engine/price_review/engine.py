"""Strict, deterministic activity-price review. No fuzzy or first-match lookup."""
from __future__ import annotations

import collections
import hashlib
import json
import re
from dataclasses import asdict, dataclass, field
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

from . import RULE_VERSION, VERSION

PLATFORM_SHEET = "Sheet0"
BRAND_SHEET = "1017-1018社群选品"
PLATFORM_COLUMNS = ("商品ID", "商品编码", "商品名称", "SKUID", "规格值", "活动价")
BRAND_COLUMNS = ("SAP#", "SAP Style", "活动价")
PASS_STATUS = "导出范围内全部一致"
MONEY = re.compile(r"(?:[¥￥]\s*)?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?\Z", re.ASCII)


@dataclass
class Cell:
    value: Any = None
    kind: str = "n"


@dataclass
class Row:
    number: int
    cells: dict[str, Cell]

    def cell(self, name: str) -> Cell:
        return self.cells.get(name, Cell())


@dataclass
class Table:
    source: str
    sheet: str
    rows: list[Row] = field(default_factory=list)
    columns: dict[str, str] = field(default_factory=dict)
    errors: list[str] = field(default_factory=list)
    blank_rows: int = 0


@dataclass
class Issue:
    severity: str
    category: str
    source: str
    row: int | None
    key: str
    message: str
    result_row: int | None = None


@dataclass
class Record:
    platform_row: int
    sku_id: str
    product_name: str
    style: str
    specification: str
    color: str
    sap: str
    platform_price_raw: str
    platform_price: str | None
    brand_row: int | None
    brand_price_raw: str
    brand_price: str | None
    difference: str | None
    status: str
    reason: str


@dataclass
class Review:
    summary: dict
    records: list[Record]
    issues: list[Issue]
    brand_only: list[dict]

    def to_dict(self):
        return asdict(self)


def raw(cell: Cell) -> str:
    return "" if cell.value is None else str(cell.value)


def text(cell: Cell, label: str) -> str:
    if cell.kind == "f":
        raise ValueError(f"{label}是公式，当前模板仅接受明确的原始值，请提供品牌确认的数值版")
    if cell.kind == "e":
        raise ValueError(f"{label}包含 Excel 错误：{raw(cell)}")
    if not isinstance(cell.value, str) or not cell.value.strip():
        raise ValueError(f"{label}须为非空文本编码，不能依赖数值格式补零")
    return cell.value.strip()


def amount(cell: Cell) -> Decimal:
    if cell.kind == "f":
        raise ValueError("活动价是公式，当前模板不使用可能过期的公式缓存，请提供已确认的数值版")
    if cell.kind == "e":
        raise ValueError(f"活动价包含 Excel 错误：{raw(cell)}")
    if isinstance(cell.value, bool) or cell.value is None:
        raise ValueError("活动价缺失或不是有效金额")
    if not isinstance(cell.value, (str, int, float, Decimal)):
        raise ValueError("活动价不是金额类型")
    value = str(cell.value).strip()
    if not MONEY.fullmatch(value):
        raise ValueError(f"活动价格式不适用（仅接受非负金额，最多两位小数）：{value}")
    try:
        number = Decimal(value.lstrip("¥￥").strip().replace(",", ""))
    except InvalidOperation:
        raise ValueError("活动价无法精确解析") from None
    if not number.is_finite():
        raise ValueError("活动价不是有限金额")
    # No arithmetic uses the ambient decimal precision: all comparisons use integer cents.
    return number


def cents(value: Decimal) -> int:
    sign, digits, exponent = value.as_tuple()
    mantissa = int("".join(str(d) for d in digits) or "0")
    return (-1 if sign else 1) * mantissa * (10 ** (exponent + 2))


def money_from_cents(value: int) -> str:
    return ("-" if value < 0 else "") + f"{abs(value) // 100}.{abs(value) % 100:02d}"


def read_table(path: str | Path, sheet: str, required: tuple[str, ...], header_row: int = 1,
               required_only: bool = False) -> Table:
    """Read actual XML rows, ignoring the frequently incorrect XLSX dimension hint."""
    import openpyxl
    from openpyxl.utils import get_column_letter

    table = Table(str(Path(path).resolve()), sheet)
    workbook = None
    try:
        if Path(path).suffix.lower() != ".xlsx":
            raise ValueError("当前模板仅支持 .xlsx 文件")
        workbook = openpyxl.load_workbook(path, read_only=True, data_only=False, keep_links=False)
        if sheet not in workbook.sheetnames:
            raise ValueError(f"缺少指定工作表「{sheet}」；实际工作表：{'、'.join(workbook.sheetnames)}")
        worksheet = workbook[sheet]
        worksheet.reset_dimensions()
        iterator = worksheet.iter_rows()
        for _ in range(header_row - 1):
            next(iterator, ())
        header_cells = next(iterator, ())
        headers = [str(c.value).strip() if c.value is not None else "" for c in header_cells]
        duplicates = [h for h, count in collections.Counter(h for h in headers if h and (not required_only or h in required)).items() if count > 1]
        if duplicates:
            raise ValueError("表头重复：" + "、".join(duplicates))
        missing = [h for h in required if h not in headers]
        if missing:
            raise ValueError(f"第{header_row}行缺少必要字段：" + "、".join(missing))
        table.columns = {h: get_column_letter(i + 1) for i, h in enumerate(headers) if h and (not required_only or h in required)}
        for number, cells in enumerate(iterator, header_row + 1):
            if required_only and not any(c.value not in (None, "") for i,c in enumerate(cells)
                                         if i < len(headers) and headers[i] in required):
                table.blank_rows += 1
                continue
            if not any(c.value not in (None, "") for c in cells):
                table.blank_rows += 1
                continue
            values = {h: Cell(cells[i].value, cells[i].data_type)
                      for i, h in enumerate(headers) if h and (not required_only or h in required) and i < len(cells)}
            table.rows.append(Row(number, values))
        if not table.rows:
            raise ValueError("指定工作表没有可复核的数据记录")
    except Exception as exc:
        table.errors.append(f"{type(exc).__name__}: {exc}")
    finally:
        if workbook:
            workbook.close()
    return table


def validate_brand(row: Row):
    key = text(row.cell("SAP#"), "SAP#")
    style = text(row.cell("SAP Style"), "SAP Style")
    if not re.fullmatch(r"\d{10}", key, flags=re.ASCII):
        raise ValueError("SAP# 不符合当前模板的10位数字文本规则")
    if not re.fullmatch(r"\d{7}", style, flags=re.ASCII) or key[:7] != style:
        raise ValueError("SAP# 前7位与 SAP Style 不一致，或 SAP Style 不是7位数字文本")
    return key, cents(amount(row.cell("活动价")))


def platform_key(row: Row):
    style = text(row.cell("商品编码"), "商品编码")
    if not re.fullmatch(r"\d{7}", style, flags=re.ASCII):
        raise ValueError("商品编码不符合当前模板的7位款号规则")
    spec = text(row.cell("规格值"), "规格值")
    match = re.match(r"^([0-9]{3})\s+([^,，]+)[,，](.+)$", spec)
    if not match or not match.group(3).strip():
        raise ValueError("规格值须为「三位色号 颜色说明,尺码」，不能可靠提取色号或尺码")
    sku = text(row.cell("SKUID"), "SKUID")
    product_id = text(row.cell("商品ID"), "商品ID")
    if not re.fullmatch(r"[0-9]+", sku) or not re.fullmatch(r"[0-9]+", product_id):
        raise ValueError("SKUID 或商品ID不是数字文本")
    return style + match.group(1)


def validate_platform(row: Row):
    return platform_key(row), cents(amount(row.cell("活动价")))


def compare(platform: Table, brand: Table, all_sizes_confirmed: bool = False) -> Review:
    issues: list[Issue] = []
    records: list[Record] = []
    brand_only: list[dict] = []
    fatal = list(platform.errors) + list(brand.errors)
    for table in (platform, brand):
        for message in table.errors:
            issues.append(Issue("错误", "表格不适用", table.sheet, None, "", message))
    if not all_sizes_confirmed:
        fatal.append("尚未确认品牌 SAP# 活动价适用于该款色的所有尺码")
        issues.append(Issue("错误", "规则未确认", "规则", None, "", fatal[-1]))
    if fatal:
        return Review({"status": "表格不适用 / 未执行", "platform_rows": len(platform.rows),
                       "brand_rows": len(brand.rows), "processed": 0, "not_processed": len(platform.rows),
                       "counts": {}, "all_sizes_confirmed": all_sizes_confirmed,
                       "rule_version": RULE_VERSION, "software_version": VERSION}, [], issues, [])

    # Only exported platform records define review scope. Index all literal brand keys
    # to catch duplicates, but validate prices only for keys needed by those records.
    scope = set()
    for row in platform.rows:
        try:
            scope.add(platform_key(row))
        except ValueError:
            pass
    index: dict[str, list[Row]] = collections.defaultdict(list)
    brand_errors: dict[int, str] = {}
    brand_amounts: dict[int, int] = {}
    scope_styles = {key[:7] for key in scope}
    uncertain_by_style: dict[str, list[int]] = collections.defaultdict(list)
    for row in brand.rows:
        # Index literal numeric keys too: validation may reject their type, but they
        # must still participate in duplicate detection rather than disappearing.
        key_cell = row.cell("SAP#")
        key = raw(key_cell).strip() if key_cell.kind not in ("f", "e") else ""
        if key:
            index[key].append(row)
        if key not in scope:
            style_cell = row.cell("SAP Style")
            style = raw(style_cell).strip() if style_cell.kind not in ("f", "e") else ""
            literal_sap = bool(re.fullmatch(r"[0-9]{10}", key))
            if not literal_sap and (style in scope_styles or not re.fullmatch(r"[0-9]{7}", style)):
                uncertain_by_style[style if style in scope_styles else "*"].append(row.number)
            elif literal_sap and style in scope_styles and key[:7] != style:
                uncertain_by_style[style].append(row.number)
            continue
        try:
            _, price = validate_brand(row)
            brand_amounts[row.number] = price
        except ValueError as exc:
            brand_errors[row.number] = str(exc)
            issues.append(Issue("错误", "品牌记录无效", brand.sheet, row.number,
                                raw(row.cell("SAP#")), str(exc)))
    for key, rows in index.items():
        if key in scope and len(rows) > 1:
            for row in rows:
                issues.append(Issue("错误", "品牌编码重复", brand.sheet, row.number, key,
                                    f"SAP# 出现{len(rows)}次（行：{','.join(str(r.number) for r in rows)}），不选取首条"))

    sku_counts = collections.Counter(raw(r.cell("SKUID")).strip() for r in platform.rows)
    spec_keys: dict[tuple[str, str], list[int]] = collections.defaultdict(list)
    for row in platform.rows:
        spec_keys[(raw(row.cell("商品编码")).strip(), raw(row.cell("规格值")).strip())].append(row.number)
    used: set[int] = set()
    for row in platform.rows:
        style = raw(row.cell("商品编码")).strip()
        specification = raw(row.cell("规格值"))
        rec = Record(row.number, raw(row.cell("SKUID")).strip(), raw(row.cell("商品名称")), style,
                     specification, "", "", raw(row.cell("活动价")), None, None, "", None, None, "待确认", "")
        reasons = []
        key, price = None, None
        try:
            key = platform_key(row)
            rec.sap, rec.color = key, key[-3:]
        except ValueError as exc:
            reasons.append(str(exc))
        try:
            price = cents(amount(row.cell("活动价")))
            rec.platform_price = money_from_cents(price)
        except ValueError as exc:
            reasons.append(str(exc))
        if rec.sku_id and sku_counts[rec.sku_id] > 1:
            reasons.append("平台 SKUID 重复，不自动合并")
        if len(spec_keys[(style, specification.strip())]) > 1:
            reasons.append("同款同规格出现多条记录，需确认是否重复导出")
        uncertain = uncertain_by_style.get(style, []) + uncertain_by_style.get("*", [])
        if uncertain:
            reasons.append("品牌表有无法排除匹配歧义的编码记录（原始行：" + ",".join(map(str, uncertain)) + "），请确认SAP#后重试")
        if key is not None:
            hits = index.get(key, [])
            # A matched brand row is covered even if a later price/duplicate check fails.
            if not hits:
                reasons.append("品牌表未找到对应 SAP#")
                rec.status = "未匹配"
            elif len(hits) > 1:
                used.update(r.number for r in hits)
                reasons.append("品牌 SAP# 不唯一，禁止取第一条")
            else:
                br = hits[0]
                used.add(br.number)
                rec.brand_row, rec.brand_price_raw = br.number, raw(br.cell("活动价"))
                if br.number in brand_errors:
                    reasons.append("品牌基准无效：" + brand_errors[br.number])
                else:
                    baseline = brand_amounts[br.number]
                    rec.brand_price = money_from_cents(baseline)
                    if not reasons:
                        rec.difference = money_from_cents(price - baseline)
                        rec.status = "一致" if price == baseline else "价格不一致"
                        if price != baseline:
                            rec.reason = "平台活动价与品牌活动价不相等（差额＝平台－品牌）"
        if reasons:
            rec.reason = "；".join(reasons)
        records.append(rec)
        if rec.status != "一致":
            issues.append(Issue("警示" if rec.status == "价格不一致" else "错误", rec.status,
                                platform.sheet, row.number, rec.sap,
                                rec.reason + (f"；平台 {rec.platform_price}，品牌 {rec.brand_price}，差额 {rec.difference}"
                                              if rec.status == "价格不一致" else ""), row.number))
    counts = dict(collections.Counter(r.status for r in records))
    unresolved = sum(n for status, n in counts.items() if status not in ("一致", "价格不一致"))
    status = "存在待确认" if unresolved else (
        "发现价格差异" if counts.get("价格不一致") else PASS_STATUS)
    summary = {"status": status, "platform_rows": len(platform.rows), "brand_rows": len(brand.rows),
               "processed": len(records), "not_processed": 0, "counts": counts,
               "matched_color_codes": len({r.sap for r in records if r.brand_row is not None}),
               "brand_covered_rows": len(used), "brand_out_of_scope_rows": len(brand.rows) - len(used),
               "brand_invalid_rows": len(brand_errors),
               "brand_duplicate_rows": sum(len(v) for k,v in index.items() if k in scope and len(v)>1),
               "review_scope": "仅平台导出记录；品牌表范围外记录不检查价格、不提示、不影响结论",
               "blank_rows_ignored": {platform.sheet: platform.blank_rows, brand.sheet: brand.blank_rows},
               "all_sizes_confirmed": True, "rule_version": RULE_VERSION, "software_version": VERSION,
               "platform_columns": platform.columns, "brand_columns": brand.columns,
               "comparison": "平台活动价 == 品牌活动价；精确整数分；差额=平台-品牌；零价允许；公式不接受"}
    assert len(records) == len(platform.rows) == sum(counts.values())
    assert len(used) <= len(brand.rows)
    return Review(summary, records, issues, brand_only)


def review_files(platform_path, brand_path, all_sizes_confirmed=False):
    platform = read_table(platform_path, PLATFORM_SHEET, PLATFORM_COLUMNS)
    brand = read_table(brand_path, BRAND_SHEET, BRAND_COLUMNS)
    return compare(platform, brand, all_sizes_confirmed)

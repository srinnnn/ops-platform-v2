from __future__ import annotations

import os
import re
import tempfile
from copy import copy
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import openpyxl
import yaml
from openpyxl import load_workbook
from openpyxl.comments import Comment
from openpyxl.utils.cell import range_boundaries
from openpyxl.utils.datetime import to_excel
from openpyxl.workbook import Workbook
from openpyxl.workbook.properties import CalcProperties
from openpyxl.worksheet.worksheet import Worksheet

from ...core.category_engine import CategoryResult
from ...core.models import (
    ChildOrderRecord,
    CoreDailyRecord,
    Issue,
    PageData,
    ParentOrderRecord,
    ProductRecord,
    SkuMapping,
)
from ...core.report_periods import week_number
from ...core.shopping_card_engine import ShoppingCardResult
from ...core.sku_engine import SkuResult
from ..readers.page_json_reader import deferred_policy
from .catalog import sku_active
from .engine import SpreadsheetEngine
from .formula_repair import (
    excel_value_to_date,
    find_date_row,
    repair_inventory_turnover_zero_guards,
    repair_mail_report_date,
    repair_sunscreen_ap,
)
from .legacy_formula_repair import repair_legacy_formulas
from .pending_issues import write_pending_issues
from .sku_adjustments import apply_sku_adjustments
from .sku_duplicates import duplicate_sku_rows

STORE_HEADER_ALIASES = {
    "支付父订单数": "支付订单数",
    "关注店铺人数": "店铺收藏买家数",
}


@dataclass(frozen=True)
class WorkbookWriteResult:
    store_row: int
    order_first_row: int
    order_last_row: int
    sales_first_row: int
    sales_last_row: int
    target_rows: dict[str, int]
    repaired_formulas: tuple[str, ...]
    engine: SpreadsheetEngine


def _excel_value(value: Any) -> Any:
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, (date, datetime)):
        return float(to_excel(value))  # type: ignore[no-untyped-call]
    return value


def _set_value(worksheet: Worksheet, row: int, column: int, value: Any) -> None:
    """源数据字符串按文本写入，避免长编号丢失及误识别为公式。"""
    cell = worksheet.cell(row, column)
    cell.value = _excel_value(value)
    if isinstance(value, str):
        cell.data_type = "s"


def _headers(worksheet: Worksheet, row: int, max_column: int) -> dict[str, int]:
    result: dict[str, int] = {}
    for column in range(1, max_column + 1):
        value = worksheet.cell(row, column).value
        if value not in (None, ""):
            result[str(value).strip()] = column
    return result


def _append_source_date_row(worksheet: Worksheet, report_date: date) -> int:
    last_row = max(
        (
            row
            for row in range(1, worksheet.max_row + 1)
            if worksheet.cell(row, 1).value not in (None, "")
        ),
        default=1,
    )
    for row in range(2, last_row + 1):
        existing = excel_value_to_date(worksheet.cell(row, 1).value)
        if existing == report_date:
            raise ValueError(f"{worksheet.title} 已存在 {report_date.isoformat()}，拒绝重复写入")
    row = max(last_row + 1, 2)
    _set_value(worksheet, row, 1, report_date)
    worksheet.cell(row, 1).number_format = "yyyy-mm-dd"
    return row


def page_store_columns(header_values: list[str]) -> dict[str, int]:
    config_root = Path(
        os.environ.get("BIORE_CONFIG_ROOT", str(Path(__file__).resolve().parents[4] / "config"))
    )
    mappings: dict[str, str] = yaml.safe_load(
        (config_root / "field_mapping.yaml").read_text(encoding="utf-8")
    )["store_page_fields"]
    result = {}
    for field, header in mappings.items():
        matches = [i for i, value in enumerate(header_values, start=1) if value == header]
        if len(matches) != 1:
            raise ValueError(f"数据源-店铺字段必须唯一：{header}")
        result[field] = matches[0]
    return result


def _write_store_source(
    workbook: Workbook, report_date: date, core: CoreDailyRecord, pages: PageData
) -> int:
    worksheet = workbook["数据源-店铺"]
    row = _append_source_date_row(worksheet, report_date)
    headers = _headers(worksheet, 1, worksheet.max_column)
    for source_header, value in (core.normalized_fields or core.raw_fields).items():
        target_header = STORE_HEADER_ALIASES.get(source_header, source_header)
        column = headers.get(target_header)
        if column is not None:
            _set_value(worksheet, row, column, value)
    header_values = [
        str(worksheet.cell(1, col).value or "").strip()
        for col in range(1, worksheet.max_column + 1)
    ]
    for field, column in page_store_columns(header_values).items():
        value = getattr(pages, field)
        if value is not None:
            _set_value(worksheet, row, column, value)
    return row


def _child_raw_row(order: ChildOrderRecord) -> tuple[Any, ...]:
    values = list(order.raw_fields[:35])
    values[0] = order.child_order_id
    values[1] = order.parent_order_id
    values[10] = order.merchant_code
    values[19] = order.product_id
    values[3] = order.product_price
    values[4] = order.quantity
    values[12] = order.buyer_payable_amount
    return tuple(_excel_value(value) for value in values)


def _write_orders(
    workbook: Workbook,
    report_date: date,
    orders: list[ChildOrderRecord],
    quarantined_codes: set[str] | None = None,
) -> tuple[int, int]:
    del report_date  # 日期已由 Reader/门禁检查；本层仅替换原始数据区域。
    worksheet = workbook["数据源-订单"]
    for cells in worksheet.iter_rows(min_row=2, max_col=37):
        for cell in cells:
            cell.value = None
    first_row = 2
    last_write_row = first_row + len(orders) - 1
    if not orders:
        return first_row, last_write_row
    for row, order in enumerate(orders, start=first_row):
        if len(order.raw_fields) != 35:
            raise ValueError(f"子订单 {order.child_order_id} 原始字段必须为35列")
        for column, value in enumerate(_child_raw_row(order), start=1):
            if column in (1, 2, 11, 20):
                worksheet.cell(row, column).number_format = "@"
            _set_value(worksheet, row, column, value)
        if order.merchant_code in (quarantined_codes or set()):
            worksheet.cell(row, 36, '=""')
            worksheet.cell(row, 36).comment = Comment(
                "SKU拆分规则待核对，此订单暂不进入SKU及品类计算；原始订单字段保留。", "碧柔日报"
            )
        else:
            worksheet.cell(row, 36, f'=TEXT(R{row},"yyyy/m/dd")')
    return first_row, last_write_row


def _sales_row(product: ProductRecord) -> tuple[Any, ...]:
    if product.raw_fields:
        values: list[Any] = []
        for index, value in enumerate(product.raw_fields):
            if index == 0:
                value = product.report_date
            elif index in (1, 3, 5):
                value = str(value).strip()
            elif index >= 8 and isinstance(value, str):
                cleaned = value.strip().replace(",", "")
                if cleaned not in ("", "-", "--"):
                    try:
                        value = (
                            float(Decimal(cleaned[:-1]) / 100)
                            if cleaned.endswith("%")
                            else float(Decimal(cleaned))
                        )
                    except Exception:
                        pass
            values.append(_excel_value(value))
        return tuple(values)
    return (
        _excel_value(product.report_date),
        product.product_id,
        product.product_name,
        product.visitors,
        product.page_views,
        _excel_value(product.bounce_rate),
        product.favorites,
        product.add_to_cart,
        product.payment_items,
        _excel_value(product.payment_amount),
        _excel_value(product.payment_conversion_rate),
        _excel_value(product.successful_refund_amount),
    )


def _write_sales_detail(
    workbook: Workbook, report_date: date, products: list[ProductRecord]
) -> tuple[int, int]:
    worksheet = workbook["销售明细"]
    if not products or any(len(p.raw_headers) != 38 or len(p.raw_fields) != 38 for p in products):
        raise ValueError("商品明细必须保留来源的38个字段；请使用归档原始数据重新制作")
    headers = products[0].raw_headers
    if len(set(headers)) != 38 or any(p.raw_headers != headers for p in products):
        raise ValueError("商品明细来源表头不一致或重复")
    old_headers = [str(worksheet.cell(1, col).value or "").strip() for col in range(1, 39)]
    existing = [
        row
        for row in range(2, worksheet.max_row + 1)
        if worksheet.cell(row, 1).value not in (None, "")
    ]
    if existing and old_headers != headers:
        raise ValueError("销售明细旧表头与38列来源不一致，需从归档输入重建历史明细")
    if any(excel_value_to_date(worksheet.cell(row, 1).value) == report_date for row in existing):
        raise ValueError(f"销售明细已存在 {report_date}，拒绝重复写入")
    for column, header in enumerate(headers, start=1):
        _set_value(worksheet, 1, column, header)
    first_row = max(existing, default=1) + 1
    last_write_row = first_row + len(products) - 1
    filter_ref = worksheet.auto_filter.ref
    filter_last_row = None
    if filter_ref:
        left, top, right, bottom = range_boundaries(filter_ref)
        if (left, top, right) == (1, 1, len(headers)) and bottom is not None:
            filter_last_row = bottom
    # Prefer the last formatted business row covered by the original filter.
    # An older generated block may already follow it without borders or alignment.
    style_row = filter_last_row if filter_last_row in existing else max(existing, default=2)
    # Copy the OpenPyXL style record without copying the source cell's value.
    styles = [worksheet.cell(style_row, c)._style for c in range(1, len(headers) + 1)]  # type: ignore[union-attr]
    if filter_last_row == style_row and styles[0] and styles[0].borderId:
        for row in existing:
            if row <= style_row:
                continue
            marker = worksheet.cell(row, 1)
            if marker.number_format != "yyyy-mm-dd" or (marker._style and marker._style.borderId):  # type: ignore[union-attr]
                continue
            for column, style in enumerate(styles, 1):
                cell = worksheet.cell(row, column)
                number_format = cell.number_format
                cell._style = copy(style)  # type: ignore[union-attr]
                cell.number_format = number_format
    for row, product in enumerate(products, start=first_row):
        for column, value in enumerate(_sales_row(product), start=1):
            _set_value(worksheet, row, column, value)
            worksheet.cell(row, column)._style = copy(styles[column - 1])  # type: ignore[union-attr]
        worksheet.cell(row, 1).number_format = "yyyy-mm-dd"
        for column in (2, 4, 6):
            worksheet.cell(row, column).number_format = "@"
    if filter_last_row is not None:
        worksheet.auto_filter.ref = f"A1:AL{last_write_row}"
    return first_row, last_write_row


def _refresh_day_week_label(worksheet: Worksheet, row: int, report_date: date) -> None:
    cell = worksheet.cell(row, 2)
    if isinstance(cell.value, str) and re.fullmatch(
        r"\s*Week\s+\d+\s*", cell.value, re.IGNORECASE
    ):
        cell.value = f"Week {week_number(report_date)}"


def _clarify_percentage_row_labels(worksheet: Worksheet) -> None:
    for row in worksheet.iter_rows(min_row=36):
        label = row[1]
        if not isinstance(label.value, str) or not re.fullmatch(
            r"\s*Week\s+\d+\s*", label.value, re.IGNORECASE
        ):
            continue
        formulas = [
            cell.value.upper()
            for cell in row
            if cell.data_type == "f" and isinstance(cell.value, str)
        ]
        if any("$E$4" in formula for formula in formulas) and not any(
            formula.startswith("=SUMIFS(") for formula in formulas
        ):
            label.value = "月构成比"


def _write_targets(
    workbook: Workbook,
    report_date: date,
    core: CoreDailyRecord,
    pages: PageData,
    shopping: ShoppingCardResult,
    category_details: dict[str, CategoryResult],
    category_groups: dict[str, set[str]],
) -> dict[str, int]:
    rows: dict[str, int] = {}
    daily = workbook["日報"]
    daily_row = find_date_row(daily, report_date)
    rows["日報"] = daily_row
    _set_value(daily, daily_row, 17, shopping.principal_amount)
    _set_value(daily, daily_row, 18, shopping.item_quantity)
    for column, name in {
        46: "支付买家数",
        47: "加购人数",
        48: "加购件数",
        49: "商品收藏买家数",
        50: "支付转化率",
        51: "客单价",
    }.items():
        _set_value(daily, daily_row, column, core.normalized_fields.get(name))

    member = workbook["粉丝&会员"]
    member_row = find_date_row(member, report_date)
    rows["粉丝&会员"] = member_row
    previous_member_row = find_date_row(member, report_date - timedelta(days=1))
    previous_total_cell = member.cell(previous_member_row, 5)
    existing_previous_total = previous_total_cell.value
    if existing_previous_total in (None, ""):
        previous_total_cell.value = pages.previous_total_fans
    # Retain the already published prior-day value. Disagreements are recorded
    # in preflight; the current day's net value follows the retained basis.
    member_values = {
        5: pages.total_fans,
        6: pages.new_fans,
        10: core.member_total,
        11: core.new_members,
        12: core.active_members,
        13: core.member_gmv,
        14: core.member_buyers,
        15: pages.member_aov,
        19: pages.old_coupon_claims,
        20: pages.old_coupon_gmv,
        21: pages.new_coupon_claims,
        22: pages.new_coupon_gmv,
    }
    for column, value in member_values.items():
        _set_value(member, member_row, column, value)
    net_fans_cell = member.cell(member_row, 7)
    if net_fans_cell.value in (None, ""):
        net_fans_cell.value = f"=E{member_row}-E{previous_member_row}"
    for pending in pages.pending_metrics:
        spec = deferred_policy()["fields"][pending["field"]]
        member[f"{spec['column']}{member_row}"].comment = Comment(
            f"{pending['label']}来源缺失或数值异常，本期留空，待核对补录。", "碧柔日报"
        )
    store = workbook["数据源-店铺"]
    buyer_column = _headers(store, 1, store.max_column).get("支付买家数")
    if buyer_column is None:
        raise ValueError("数据源-店铺缺少全店支付买家数字段")
    store_row = find_date_row(store, report_date)
    denominator = store.cell(store_row, buyer_column).coordinate
    member.cell(member_row, 18, f"=IFERROR(N{member_row}/'数据源-店铺'!{denominator},\"\")")
    member.cell(member_row, 18).number_format = "0.00%"
    for sheet_name in ("防晒", "卸妆", "洁面"):
        worksheet = workbook[sheet_name]
        target_row = find_date_row(worksheet, report_date)
        rows[sheet_name] = target_row
        if sheet_name in ("防晒", "卸妆"):
            _refresh_day_week_label(worksheet, target_row, report_date)
            _clarify_percentage_row_labels(worksheet)
        ttl_header_values = [
            str(worksheet.cell(2, column).value or "").strip()
            for column in range(1, worksheet.max_column + 1)
        ]
        header_values = [
            str(worksheet.cell(3, column).value or "").strip()
            for column in range(1, worksheet.max_column + 1)
        ]
        ttl_quantity_column, _ = category_ttl_columns(ttl_header_values)
        column_pairs = category_output_columns(header_values, category_groups[sheet_name])
        ttl_quantity = sum(
            (category_details[category].quantity for category in category_groups[sheet_name]),
            Decimal("0"),
        )
        _set_value(worksheet, target_row, ttl_quantity_column, ttl_quantity)
        for category in category_groups[sheet_name]:
            result = category_details[category]
            amount_column, quantity_column = column_pairs[category]
            _set_value(worksheet, target_row, amount_column, result.amount)
            _set_value(worksheet, target_row, quantity_column, result.quantity)
    _set_value(workbook["数据源-单品计算"], 5, 12, report_date)
    workbook["数据源-单品计算"]["L5"].number_format = "yyyy-mm-dd"
    return rows


def _write_sku_day(
    workbook: Workbook,
    report_date: date,
    sku_rows: list[SkuResult],
    quarantined_barcodes: set[str] | None = None,
) -> None:
    worksheet = workbook["SKU销售明细"]
    columns = [
        column
        for column, cell in enumerate(worksheet[1], start=1)
        if excel_value_to_date(cell.value) == report_date
    ]
    if len(columns) != 1:
        raise ValueError(f"SKU销售明细日期 {report_date} 未唯一匹配")
    column = columns[0]
    quantities: dict[str, Decimal] = {}
    for item in sku_rows:
        quantities[item.barcode] = quantities.get(item.barcode, Decimal("0")) + item.quantity
    duplicates = duplicate_sku_rows(workbook)
    for row in range(2, worksheet.max_row + 1):
        raw = worksheet.cell(row, 6).value
        if raw in (None, ""):
            continue
        code = str(raw).strip()
        if not sku_active(workbook, code, report_date):
            _set_value(worksheet, row, column, None)
            continue
        if code in duplicates and quantities.get(code, Decimal("0")) != 0:
            _set_value(worksheet, row, column, None)
            worksheet.cell(row, column).comment = Comment(
                "同一编码对应多行，本日销量暂不分配，避免重复计入月累计。"
                "原订单及其他指标保留；请在工作台核对重复SKU行后从归档重算。",
                "碧柔日报",
            )
            continue
        if code in (quarantined_barcodes or set()):
            _set_value(worksheet, row, column, None)
            worksheet.cell(row, column).comment = Comment(
                "相关订单的拆分规则待核对，本日SKU销量留空；待确认后重算。", "碧柔日报"
            )
        else:
            _set_value(worksheet, row, column, quantities.get(code, Decimal("0")))


def _write_business_records(
    workbook: Workbook, report_date: date, records: list[dict[str, Any]]
) -> None:
    if not records:
        return
    title = "业务处理记录"
    if title not in workbook:
        sheet = workbook.create_sheet(title)
        sheet.append(
            [
                "日期",
                "商家编码",
                "处理类型",
                "原始数量",
                "买家应付货款去重合计",
                "商品展示金额合计",
                "来源文件",
                "来源行",
                "处理说明",
                "确认依据",
                "业务表SHA256",
                "记录时间",
            ]
        )
        sheet.freeze_panes = "A2"
    else:
        sheet = workbook[title]
    for record in records:
        values = [
            report_date,
            record["code"],
            record["kind"],
            Decimal(record["quantity"]),
            Decimal(record["payable"]),
            Decimal(record["display"]),
            record["source"],
            ", ".join(map(str, record["rows"])),
            record["explanation"],
            record["evidence"],
            record["workbook_sha256"],
            datetime.now().astimezone().isoformat(timespec="seconds"),
        ]
        row = sheet.max_row + 1
        for column, value in enumerate(values, start=1):
            _set_value(sheet, row, column, value)
        sheet.cell(row, 1).number_format = "yyyy-mm-dd"
        sheet.cell(row, 2).number_format = "@"


def category_output_columns(
    header_values: list[str], categories: set[str]
) -> dict[str, tuple[int, int]]:
    result: dict[str, tuple[int, int]] = {}
    for category in categories:
        matches = [index for index, value in enumerate(header_values, start=1) if value == category]
        if len(matches) < 2:
            raise ValueError(f"模板缺少 {category} 的销售额列或数量列")
        result[category] = (matches[0], matches[1])
    return result


def category_ttl_columns(header_values: list[str]) -> tuple[int, int]:
    normalized = ["".join(value.split()).upper() for value in header_values]
    quantity_matches = [
        index for index, value in enumerate(normalized, start=1) if value == "销售只数TTL"
    ]
    aov_matches = [index for index, value in enumerate(normalized, start=1) if value == "客单价TTL"]
    if not quantity_matches or not aov_matches:
        raise ValueError("模板缺少销售只数TTL列或客单价TTL列")
    return quantity_matches[0], aov_matches[0]


def write_workbook(
    path: Path,
    report_date: date,
    core: CoreDailyRecord,
    products: list[ProductRecord],
    child_orders: list[ChildOrderRecord],
    parent_orders: list[ParentOrderRecord],
    pages: PageData,
    shopping: ShoppingCardResult,
    category_details: dict[str, CategoryResult],
    category_groups: dict[str, set[str]],
    *,
    pending_issues: list[Issue] | None = None,
    sku_rows: list[SkuResult] | None = None,
    business_records: list[dict[str, Any]] | None = None,
    quarantined_codes: set[str] | None = None,
    quarantined_barcodes: set[str] | None = None,
    sku_mappings: list[SkuMapping] | None = None,
    sku_adjustments: Path | None = None,
) -> WorkbookWriteResult:
    del parent_orders  # I4 已在 Core 计算购物金，模板不保存父订单原表。
    workbook = load_workbook(path, data_only=False)
    try:
        store_row = _write_store_source(workbook, report_date, core, pages)
        order_first, order_last = _write_orders(
            workbook, report_date, child_orders, quarantined_codes
        )
        if sku_mappings is not None and sku_adjustments is not None:
            apply_sku_adjustments(workbook, sku_mappings, sku_adjustments)
        sales_first, sales_last = _write_sales_detail(workbook, report_date, products)
        target_rows = _write_targets(
            workbook,
            report_date,
            core,
            pages,
            shopping,
            category_details,
            category_groups,
        )
        if sku_rows is not None:
            _write_sku_day(workbook, report_date, sku_rows, quarantined_barcodes)
        _write_business_records(workbook, report_date, business_records or [])
        repaired = repair_sunscreen_ap(workbook)
        repaired.extend(repair_legacy_formulas(workbook))
        repaired.extend(repair_mail_report_date(workbook))
        manual_gmv_achievement = workbook["数据源-邮件"]["E5"]
        if manual_gmv_achievement.data_type != "f":
            manual_gmv_achievement.value = None
        repaired.extend(repair_inventory_turnover_zero_guards(workbook))
        write_pending_issues(workbook, report_date, pending_issues or [])
        workbook.calculation = CalcProperties(
            calcMode="auto",
            fullCalcOnLoad=True,
            forceFullCalc=True,
        )
        save_workbook_atomic(workbook, path)
        return WorkbookWriteResult(
            store_row=store_row,
            order_first_row=order_first,
            order_last_row=order_last,
            sales_first_row=sales_first,
            sales_last_row=sales_last,
            target_rows=target_rows,
            repaired_formulas=tuple(repaired),
            engine=SpreadsheetEngine(
                kind="openpyxl",
                version=openpyxl.__version__,
                executable=Path(openpyxl.__file__).resolve(),
            ),
        )
    finally:
        workbook.close()


def save_workbook_atomic(workbook: Workbook, path: Path) -> None:
    """先保存完整副本，再原子替换当前任务文件。"""
    descriptor, temporary = tempfile.mkstemp(suffix=".xlsx", dir=path.parent)
    os.close(descriptor)
    temporary_path = Path(temporary)
    try:
        workbook.save(temporary_path)
        os.replace(temporary_path, path)
    finally:
        temporary_path.unlink(missing_ok=True)

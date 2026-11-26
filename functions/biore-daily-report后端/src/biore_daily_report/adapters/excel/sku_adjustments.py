"""Apply reviewed mapping adjustments to the copied calculation sheet."""

from __future__ import annotations

from pathlib import Path

import yaml
from openpyxl.workbook import Workbook

from ...core.models import SkuMapping


def apply_sku_adjustments(workbook: Workbook, mappings: list[SkuMapping], config: Path) -> None:
    rules = yaml.safe_load(config.read_text("utf-8")) or {}
    if rules.get("approved", True) is not True:
        return
    sheet = workbook["数据源-单品计算"]
    sku_sheet = workbook["SKU销售明细"]
    sku_barcodes = {str(cell.value).strip() for col in sku_sheet.iter_cols(
        min_col=6, max_col=6, min_row=2) for cell in col if cell.value is not None}
    for mapping in mappings:
        if mapping.source.sheet == "overrides":
            row = int(mapping.source.business_key.rsplit("template-row-", 1)[1])
            rule = rules["overrides"][mapping.source.row - 1]
            if str(sheet.cell(row, 11).value).strip() != mapping.barcode:
                raise ValueError("SKU映射调整与模板条码不符")
            unsupported = {key for key in ("category", "barcode") if key in rule}
            if unsupported:
                raise ValueError("SKU对照修改涉及类别或条码公式，需提供核实后的新模板")
            if "quantity_multiplier" in rule:
                sheet.cell(row, 9, float(mapping.quantity_multiplier))
            if "amount_divisor" in rule:
                sheet.cell(row, 10, float(mapping.amount_divisor))
        elif mapping.source.sheet == "additions":
            if mapping.barcode not in sku_barcodes:
                raise ValueError(f"SKU销售明细缺少已确认条码 {mapping.barcode}，需补齐模板")
            row = sheet.max_row + 1
            values: dict[int, str | float] = {
                3: mapping.primary_code, 4: mapping.fallback_code or mapping.primary_code,
                8: mapping.category, 9: float(mapping.quantity_multiplier),
                10: float(mapping.amount_divisor), 11: mapping.barcode, 22: "BIORE_ADDITION",
            }
            for column, value in values.items():
                cell = sheet.cell(row, column, value)
                if isinstance(value, str):
                    cell.data_type = "s"
            sheet.cell(row, 13, f'=SUMIFS(\'数据源-订单\'!$E:$E,\'数据源-订单\'!$K:$K,$C{row},'
                                  '\'数据源-订单\'!$AJ:$AJ,TEXT($L$5,"yyyy/m/dd"))')
            sheet.cell(row, 14, f'=SUMIFS(\'数据源-订单\'!$M:$M,\'数据源-订单\'!$K:$K,$C{row},'
                                  '\'数据源-订单\'!$AJ:$AJ,TEXT($L$5,"yyyy/m/dd"))')
            sheet.cell(row, 15, f'=SUMIFS(\'数据源-订单\'!$E:$E,\'数据源-订单\'!$K:$K,$D{row},'
                                  '\'数据源-订单\'!$AJ:$AJ,TEXT($L$5,"yyyy/m/dd"))')
            sheet.cell(row, 16, f'=SUMIFS(\'数据源-订单\'!$M:$M,\'数据源-订单\'!$K:$K,$D{row},'
                                  '\'数据源-订单\'!$AJ:$AJ,TEXT($L$5,"yyyy/m/dd"))')
            if mapping.fallback_code and mapping.fallback_code != mapping.primary_code:
                sheet.cell(row, 17, f'=I{row}*(M{row}+O{row})')
                sheet.cell(row, 18, f'=(N{row}+P{row})/J{row}')
            else:
                sheet.cell(row, 17, f'=I{row}*O{row}')
                sheet.cell(row, 18, f'=P{row}/J{row}')

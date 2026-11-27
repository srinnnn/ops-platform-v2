"""Bounded, auditable repairs for confirmed defects in legacy report copies."""

from __future__ import annotations

import os
import re
from copy import copy
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

import yaml
from openpyxl.utils import get_column_letter
from openpyxl.utils.cell import range_boundaries
from openpyxl.workbook import Workbook
from openpyxl.worksheet.formula import ArrayFormula

from .formula_repair import excel_value_to_date, guarded_inventory_turnover_formula


def legacy_formula_policy() -> dict[str, Any]:
    default = Path(__file__).resolve().parents[4] / "config"
    root = Path(os.environ.get("BIORE_CONFIG_ROOT", str(default)))
    return dict(yaml.safe_load((root / "legacy_formula_repairs.yaml").read_text("utf-8")))


def _text(value: Any) -> str | None:
    if isinstance(value, ArrayFormula):
        return str(value.text)
    return value if isinstance(value, str) else None


def member_missing_formula(workbook: Workbook, row: int, policy: dict[str, Any]) -> str:
    source = workbook[policy["source_sheet"]]
    matches = [c.column for c in source[1] if c.value == policy["source_buyer_header"]]
    if len(matches) != 1:
        raise ValueError("会员公式修复需要唯一的全店支付买家数字段")
    end = get_column_letter(int(matches[0]))
    n, a, name = policy["numerator_column"], policy["date_column"], source.title
    return (f'=IF({n}{row}="","",IFERROR({n}{row}/'
            f'VLOOKUP({a}{row},\'{name}\'!$A:${end},{matches[0]},0),""))')


def dormant_lookup_formula(formula: str, row: int, policy: dict[str, Any]) -> str:
    name, col = policy["catalog_sheet"], policy["catalog_key_column"]
    key, quantity, amount = (policy[k] for k in ("key_column", "quantity_column", "amount_column"))
    guard = (f'AND(COUNTIF(\'{name}\'!${col}:${col},${key}{row})=0,'
             f'${quantity}{row}=0,${amount}{row}=0,'
             f'COUNTIF(\'{policy["order_sheet"]}\'!${policy["order_code_column"]}:'
             f'${policy["order_code_column"]},${policy["primary_column"]}{row})=0,'
             f'COUNTIF(\'{policy["order_sheet"]}\'!${policy["order_code_column"]}:'
             f'${policy["order_code_column"]},${policy["fallback_column"]}{row})=0)')
    return f'=IF({guard},"",{formula[1:]})'


def expected_legacy_replacement(
    workbook: Workbook, sheet: str, address: str, policy: dict[str, Any] | None = None,
) -> str | None:
    """Return an exact allowed replacement; unknown formulas are never rewritten."""
    policy = policy or legacy_formula_policy()
    cell = workbook[sheet][address]
    formula = _text(cell.value)
    if cell.data_type != "f" or not formula:
        return None
    guard = policy["historical_live_source_guard"]
    if (sheet in guard["daily_sheets"] and guard["source_sheet"] in workbook
            and formula.upper().startswith("=SUMIFS(")
            and guard["source_sheet"] in formula):
        row_date = excel_value_to_date(
            workbook[sheet][f'{guard["date_column"]}{cell.row}'].value
        )
        report_date = excel_value_to_date(
            workbook[guard["source_sheet"]][guard["report_date_cell"]].value
        )
        if row_date is not None and report_date is not None and row_date >= report_date:
            return (f'=IF(${guard["date_column"]}{cell.row}='
                    f'\'{guard["source_sheet"]}\'!${guard["report_date_cell"][0]}$'
                    f'{guard["report_date_cell"][1:]},{formula[1:]},"")')
    sku = policy["sku"]
    if sheet == sku["sheet"]:
        fixed = sku["fixed_turnover"].get(address)
        if fixed:
            if formula == fixed["formula"]:
                return None
            identity = str(workbook[sheet][f'{sku["identity_column"]}{cell.row}'].value)
            if identity != fixed["barcode"] or formula not in fixed["accepted"]:
                raise ValueError(f"{sheet}!{address}与已核实SKU及旧公式不符，停止修复")
            return str(fixed["formula"])
        row = cell.row
        if cell.column_letter == "AU" and formula in {
            f'=(AT{row}+AR{row})/AS{row}',
            f'=IF(AS{row}=0,"",(AT{row}+AR{row})/AS{row})',
        }:
            return guarded_inventory_turnover_formula(row)
        p, e = sku["purchase_column"], sku["case_size_column"]
        if cell.column_letter == sku["box_column"] and formula == f'={p}{row}/{e}{row}':
            return (f'=IF(AND(ISNUMBER({e}{row}),{e}{row}>0,'
                    f'OR(ISNUMBER({p}{row}),{p}{row}="")),{p}{row}/{e}{row},"")')
    mapping = policy["dormant_mapping"]
    if (sheet == mapping["sheet"] and formula.startswith("=SUMIFS(")
            and formula.endswith(",$L$5)") and mapping["order_sheet"] in formula
            and "!$AJ:$AJ" in formula):
        return formula[:-len(",$L$5)")] + ',TEXT($L$5,"yyyy/m/dd"))'
    if sheet == mapping["sheet"] and cell.row >= mapping["first_row"]:
        for activity in mapping.get("activities", []):
            row = cell.row
            codes = {str(workbook[sheet][f'{column}{row}'].value) for column in
                     [mapping["primary_column"], mapping["fallback_column"]]}
            if activity["merchant_code"] not in codes:
                continue
            key = str(workbook[sheet][f'{mapping["key_column"]}{row}'].value)
            if key != activity["template_key"]:
                raise ValueError("活动权益的原标识变化，停止历史映射修复")
            labels = {"G": "活动权益", "H": activity["category"],
                      "L": activity["merchant_code"], "S": activity["description"]}
            if cell.column_letter in labels:
                replacement = f'="{labels[cell.column_letter]}"'
                if formula == replacement:
                    return None
                if (mapping["catalog_sheet"] not in formula
                        or not re.match(r"^=(?:VLOOKUP|LOOKUP)\(", formula, re.IGNORECASE)):
                    raise ValueError("活动权益原取数公式变化，停止修复")
                return replacement
            if cell.column_letter in {"M", "N", "O", "P"}:
                if formula.endswith(',TEXT($L$5,"yyyy/m/dd"))'):
                    return None
                if formula.startswith("=SUMIFS(") and formula.endswith(",$L$5)"):
                    return formula[:-len(",$L$5)")] + ',TEXT($L$5,"yyyy/m/dd"))'
        if cell.column_letter in mapping["lookup_columns"] and not formula.startswith("=IF(AND("):
            key = workbook[sheet][f'{mapping["key_column"]}{cell.row}'].value
            catalog = workbook[mapping["catalog_sheet"]]
            keys = {str(c.value) for c in catalog[mapping["catalog_key_column"]]}
            # Restrict this change to existing legacy lookup formulas for orphan keys.
            if (key not in (None, "") and str(key) not in keys
                    and mapping["catalog_sheet"] in formula
                    and re.match(r"^=(?:VLOOKUP|LOOKUP)\(", formula, re.IGNORECASE)):
                return dormant_lookup_formula(formula, cell.row, mapping)
    helpers = policy["legacy_order_helpers"]
    if sheet == helpers["sheet"] and cell.column_letter in helpers["value_columns"]:
        flag = f'{helpers["flag_column"]}{cell.row}'
        value = f'{helpers["value_columns"][cell.column_letter]}{cell.row}'
        if formula == f'=IF({flag}="否",{value},0)':
            return f'=IF(ISERROR({flag}),"",IF({flag}="","",{formula[1:]}))'
    mail = policy["future_mail_lookup"]
    if (sheet == mail["sheet"] and mail["first_row"] <= cell.row <= mail["last_row"]
            and cell.column_letter in mail["columns"]
            and formula.upper().startswith("=VLOOKUP(")
            and mail["source_sheet"] in formula):
        key = f'${mail["date_column"]}{cell.row}'
        if formula.startswith(f'=VLOOKUP({key},'):
            return (f'=IF(COUNTIF(\'{mail["source_sheet"]}\'!$A:$A,{key})=0,'
                    f'"",{formula[1:]})')
    for area in policy["empty_ratio_ranges"].get(sheet, []):
        left, top, right, bottom = range_boundaries(area)
        if (left <= cell.column <= right and top <= cell.row <= bottom
                and not isinstance(cell.value, ArrayFormula) and "/" in formula
                and "#REF!" not in formula and not formula.upper().startswith("=IFERROR(")):
            return '=IFERROR(' + formula[1:] + ',"")'
    return None


def repair_legacy_formulas(workbook: Workbook) -> list[str]:
    policy = legacy_formula_policy()
    guard = policy["historical_live_source_guard"]
    if guard["source_sheet"] in workbook:
        report_date = excel_value_to_date(
            workbook[guard["source_sheet"]][guard["report_date_cell"]].value
        )
        for name in guard["daily_sheets"]:
            if name not in workbook or report_date is None:
                continue
            daily_sheet = workbook[name]
            for cells in daily_sheet:
                row_date = excel_value_to_date(
                    daily_sheet[f'{guard["date_column"]}{cells[0].row}'].value
                )
                if row_date is None or row_date >= report_date:
                    continue
                for cell in cells:
                    formula = _text(cell.value)
                    if (cell.data_type == "f" and formula
                            and formula.upper().startswith("=SUMIFS(")
                            and guard["source_sheet"] in formula):
                        raise ValueError(
                            f"{name}!{cell.coordinate}为{row_date}历史行，"
                            f"却引用{report_date}当前单品计算区；"
                            "需核对同日原始订单，停止修复以防跨日改写"
                        )
    repaired = []
    numeric = policy["order_numeric_types"]
    if numeric["sheet"] in workbook:
        source = workbook[numeric["sheet"]]
        for column, header in numeric["columns"].items():
            if source[f"{column}1"].value != header:
                continue
            for cells in source.iter_rows(min_row=2):
                cell = source[f"{column}{cells[0].row}"]
                if (cell.data_type == "f" or not isinstance(cell.value, str)
                        or not cell.value.strip()):
                    continue
                try:
                    number = Decimal(cell.value.strip().replace(",", ""))
                except InvalidOperation as exc:
                    raise ValueError(f"{source.title}!{cell.coordinate}不是合法数值") from exc
                if not number.is_finite() or number < 0:
                    raise ValueError(f"{source.title}!{cell.coordinate}不是非负有限数值")
                cell.value = float(number)
    member = policy["member"]
    if member["sheet"] in workbook and member["source_sheet"] in workbook:
        member_sheet = workbook[member["sheet"]]
        for row in range(member["first_row"], member["first_row"] + member["slots"]):
            cell = member_sheet[f'{member["output_column"]}{row}']
            if (cell.value is None
                    and excel_value_to_date(member_sheet[f'{member["date_column"]}{row}'].value)):
                cell.value = member_missing_formula(workbook, row, member)
                repaired.append(f"{member_sheet.title}!{cell.coordinate}")
    for sheet in workbook.worksheets:
        # Iterate existing cells; range guards must not inflate the source worksheet.
        for cells in list(sheet):
            for cell in cells:
                if cell.data_type != "f":
                    continue
                replacement = expected_legacy_replacement(
                    workbook, sheet.title, cell.coordinate, policy
                )
                if replacement:
                    if isinstance(cell.value, ArrayFormula):
                        value = copy(cell.value)
                        value.text = replacement
                        cell.value = value
                    else:
                        cell.value = replacement
                    repaired.append(f"{sheet.title}!{cell.coordinate}")
    return repaired

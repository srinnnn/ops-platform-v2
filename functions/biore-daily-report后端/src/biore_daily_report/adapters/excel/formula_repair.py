from __future__ import annotations

import re
from datetime import date, datetime, timedelta
from typing import Any

from openpyxl.workbook import Workbook
from openpyxl.worksheet.worksheet import Worksheet

MAIL_REPORT_DATE_FORMULA = "='数据源-单品计算'!$L$5"
_STANDARD_TURNOVER_PATTERN = re.compile(
    r"^=\(AT(?P<row>\d+)\+AR(?P=row)\)/AS(?P=row)$", re.IGNORECASE
)


def excel_value_to_date(value: Any) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, (int, float)) and value > 20000:
        return (datetime(1899, 12, 30) + timedelta(days=float(value))).date()
    if isinstance(value, str):
        text = value.strip().split(" ")[0]
        for fmt in ("%Y-%m-%d", "%Y/%m/%d"):
            try:
                return datetime.strptime(text, fmt).date()
            except ValueError:
                pass
    return None


def find_date_row(worksheet: Worksheet, report_date: date, column: int = 1) -> int:
    matches = [
        row for row in range(1, worksheet.max_row + 1)
        if excel_value_to_date(worksheet.cell(row, column).value) == report_date
    ]
    if len(matches) != 1:
        raise ValueError(
            f"{worksheet.title} 日期 {report_date.isoformat()} 必须唯一，实际 {len(matches)} 行"
        )
    return matches[0]


def repair_sunscreen_ap(workbook: Workbook) -> list[str]:
    worksheet = workbook["防晒"]
    last_row = worksheet.max_row
    repaired: list[str] = []
    for row in range(4, last_row + 1):
        e_formula = worksheet.cell(row, 5).value
        is_business_row = (
            row == 4
            or excel_value_to_date(worksheet.cell(row, 1).value) is not None
            or (isinstance(e_formula, str) and e_formula.upper().startswith("=SUM(H"))
        )
        if not is_business_row:
            continue
        formula = f'=IFERROR(H{row}/Y{row},"")'
        cell = worksheet.cell(row, 42)
        if cell.value != formula:
            cell.value = formula
            repaired.append(f"防晒!AP{row}")
    return repaired


def guarded_inventory_turnover_formula(row: int) -> str:
    return (f'=IF(AS{row}=0,"",IF(AND(ISNUMBER(AT{row}),'
            f'OR(ISNUMBER(AR{row}),AR{row}="")),(AT{row}+AR{row})/AS{row},""))')


def repair_mail_report_date(workbook: Workbook) -> list[str]:
    cell = workbook["数据源-邮件"]["C4"]
    if cell.value == MAIL_REPORT_DATE_FORMULA:
        return []
    cell.value = MAIL_REPORT_DATE_FORMULA
    return ["数据源-邮件!C4"]


def repair_inventory_turnover_zero_guards(workbook: Workbook) -> list[str]:
    worksheet = workbook["SKU销售明细"]
    last_row = worksheet.max_row
    repaired: list[str] = []
    for row in range(2, last_row + 1):
        formula = worksheet.cell(row, 47).value
        if not isinstance(formula, str):
            continue
        match = _STANDARD_TURNOVER_PATTERN.fullmatch(formula.replace(" ", ""))
        if match is None or int(match.group("row")) != row:
            continue
        guarded = guarded_inventory_turnover_formula(row)
        worksheet.cell(row, 47).value = guarded
        repaired.append(f"SKU销售明细!AU{row}")
    return repaired

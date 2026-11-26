"""Semantic daily fields for category-column moves and cross-month reporting."""

from __future__ import annotations

from datetime import date
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from openpyxl import load_workbook

from .formula_repair import excel_value_to_date

CATEGORY_SHEETS = ("防晒", "卸妆", "洁面")


class HeaderView:
    def __init__(self, sheet: Any) -> None:
        self.rows = list(sheet.iter_rows(max_row=3, values_only=True))
        self.max_column = max((len(row) for row in self.rows), default=0)

    def cell(self, row: int, col: int) -> Any:
        values = self.rows[row - 1] if row <= len(self.rows) else ()
        return SimpleNamespace(value=values[col - 1] if col <= len(values) else None)


def category_fields(sheet: Any) -> dict[str, int]:
    sheet = sheet if isinstance(sheet, HeaderView) else HeaderView(sheet)
    fields = {"target": 3, "amount|TOTAL": 5, "previous": 6}
    seen: dict[str, int] = {}
    section = ""
    for col in range(8, sheet.max_column + 1):
        header = sheet.cell(2, col).value
        if header not in (None, ""):
            section = str(header).strip()
        value = sheet.cell(3, col).value
        if not isinstance(value, str) or not value.strip():
            continue
        label = value.strip()
        occurrence = seen.get(label, 0)
        if "单价" in section or "客单价" in section:
            continue
        metric = (
            "quantity"
            if any(k in section for k in ("数量", "只数", "销量"))
            else "amount"
            if "销售额" in section or "GMV" in section
            else "amount"
            if occurrence == 0
            else "quantity"
        )
        if occurrence < 2 or f"{metric}|{label}" not in fields:
            fields[f"{metric}|{label}"] = col
        seen[label] = occurrence + 1
    for col in range(1, sheet.max_column + 1):
        label = "".join(str(sheet.cell(2, col).value or "").split()).upper()
        for alias, key in {
            "目标": "target",
            "销售额TTL": "amount|TOTAL",
            "往年支付金额": "previous",
        }.items():
            if label == alias:
                fields[key] = col
        if label == "销售只数TTL":
            fields["quantity|TOTAL"] = col
    return fields


def identity_fields(sheet: Any) -> dict[str, int]:
    sheet = sheet if isinstance(sheet, HeaderView) else HeaderView(sheet)
    fields = category_fields(sheet)
    used = set(fields.values())
    counts: dict[str, int] = {}
    section = ""
    for col in range(1, sheet.max_column + 1):
        value = sheet.cell(2, col).value
        if value not in (None, ""):
            section = str(value).strip()
        if col in used:
            continue
        label = str(sheet.cell(3, col).value or "").strip()
        key = f"other:{section}|{label}"
        if not section and not label:
            key = f"unlabelled:{col}"
        occurrence = counts.get(key, 0)
        counts[key] = occurrence + 1
        fields[f"{key}|{occurrence}"] = col
    return fields


def semantic_snapshot(path: Path, day: date) -> dict[str, dict[str, Any]]:
    book = load_workbook(path, data_only=True, read_only=False)
    try:
        result = {}
        for name in CATEGORY_SHEETS:
            sheet = book[name]
            matches = [
                r
                for r in range(1, sheet.max_row + 1)
                if excel_value_to_date(sheet.cell(r, 1).value) == day
            ]
            if len(matches) != 1:
                raise ValueError(f"{name}日期未唯一匹配：{day}")
            result[name] = {
                field: sheet.cell(matches[0], col).value
                for field, col in category_fields(sheet).items()
            }
        return result
    finally:
        book.close()


def mail_readiness(path: Path, day: date, has_pending: bool) -> dict[str, Any]:
    book = load_workbook(path, read_only=True, data_only=True)
    try:
        if "数据源-邮件" not in book:
            return {"state": "needs_maintenance", "missing": ["邮件工作表"]}
        sheet = book["数据源-邮件"]
        missing = [
            label
            for cell, label in zip(
                ("D5", "D6", "D7", "D8", "D9", "D10", "D11"),
                ("GMV", "防晒", "卸妆", "洁面", "访客", "转化率", "客单价"),
                strict=True,
            )
            if not isinstance(sheet[cell].value, (int, float))
            or isinstance(sheet[cell].value, bool)
        ]
        if excel_value_to_date(sheet["C4"].value) != day:
            missing.append("报告日期")
        return {
            "state": "needs_confirmation"
            if has_pending
            else "needs_maintenance"
            if missing
            else "automatic_fields_verified",
            "missing": missing,
            "manual_achievement": "保留业务填写，发送前请确认达成率",
        }
    finally:
        book.close()

"""Fill explicitly deferred daily values in isolated report copies, then recalculate."""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from pathlib import Path

from openpyxl import load_workbook
from openpyxl.comments import Comment

from ..readers.page_json_reader import deferred_policy, metric_number
from .excel_recalculator import recalculate_workbook
from .formula_repair import find_date_row
from .template_guard import audit_calculated_formula_errors, audit_formula_preservation


def supplement_workbook(
    source: Path,
    target: Path,
    day: date,
    values: dict[str, str],
    basis: str,
    actor: str,
) -> None:
    workbook = load_workbook(source)
    try:
        for field, raw in values.items():
            spec = deferred_policy()["fields"][field]
            metric_number(field, raw)
            sheet = workbook[spec["sheet"]]
            row = find_date_row(sheet, day)
            cell = sheet[f"{spec['column']}{row}"]
            if cell.value not in (None, ""):
                raise ValueError("补录不能覆盖已有数值或公式")
            number = Decimal(raw)
            cell.value = int(number) if number == number.to_integral_value() else float(number)
            cell.comment = Comment(f"补录确认人：{actor}\n确认依据：{basis}", "碧柔日报")
        workbook.save(target)
    finally:
        workbook.close()
    recalculate_workbook(target)
    issues = audit_formula_preservation(source, target, day)
    issues.extend(audit_calculated_formula_errors(target, source))
    if any(issue.severity == "error" for issue in issues):
        raise ValueError("补录后的公式或计算结果校验失败")

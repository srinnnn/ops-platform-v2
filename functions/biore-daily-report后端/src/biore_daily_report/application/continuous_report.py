"""Continuous ledger workbook projection and bounded monthly-template transformation."""

from __future__ import annotations

import calendar
import math
import re
from collections import Counter
from copy import copy
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

import yaml
from openpyxl import Workbook, load_workbook
from openpyxl.cell.cell import MergedCell
from openpyxl.formula import Tokenizer
from openpyxl.formula.tokenizer import TokenizerError
from openpyxl.formula.translate import Translator
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import column_index_from_string, get_column_letter

from ..adapters.excel.continuation_archive import attach_continuation
from ..adapters.excel.excel_recalculator import recalculate_workbook
from ..adapters.excel.formula_cache import validate_formula_caches
from ..adapters.excel.formula_repair import excel_value_to_date, find_date_row
from ..adapters.excel.legacy_formula_repair import repair_legacy_formulas
from ..adapters.excel.semantic_snapshot import CATEGORY_SHEETS, identity_fields
from ..adapters.excel.template_guard import audit_calculated_formula_errors
from ..core.issue_scope import is_out_of_scope_legacy_issue
from .pipeline import CONFIG_ROOT
from .range_report import validate_range_template


def continuous_rules() -> dict[str, Any]:
    return dict(
        yaml.safe_load((CONFIG_ROOT / "continuous_report.yaml").read_text(encoding="utf-8"))
    )


def dates_between(start: date, end: date) -> list[date]:
    if end < start:
        return []
    return [start + timedelta(days=n) for n in range((end - start).days + 1)]


def _valid_import_number(value: Any) -> bool:
    """Recognize finite numeric values, including properly grouped Excel text numbers."""
    if isinstance(value, bool):
        return False
    if isinstance(value, (int, float)):
        return math.isfinite(value)
    if not isinstance(value, str):
        return False
    text = value.strip()
    if not re.fullmatch(r"[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?", text):
        return False
    try:
        return math.isfinite(float(text.replace(",", "")))
    except (ValueError, OverflowError):
        return False


def inspect_import(path: Path) -> dict[str, Any]:
    """Require populated business outputs, including legitimate zero; ignore predated slots."""
    rules = continuous_rules()
    cached = load_workbook(path, read_only=True, data_only=True)
    try:
        sheet_dates: dict[str, dict[date, list[Any]]] = {}
        for name, spec in rules["sheets"].items():
            if name not in cached:
                raise ValueError(f"模板结构不兼容：缺少{name}")
            rows: dict[date, list[Any]] = {}
            for row in cached[name].iter_rows(values_only=True):
                day = excel_value_to_date(row[spec["date_column"] - 1])
                if day is None:
                    continue
                if day in rows:
                    raise ValueError(f"{name}日期重复：{day}")
                rows[day] = list(row)
            sheet_dates[name] = rows
        common = set.intersection(*(set(rows) for rows in sheet_dates.values()))
        if not common:
            raise ValueError("各表没有共同日期")
        month_counts = Counter(day.strftime("%Y-%m") for day in common)
        month = month_counts.most_common(1)[0][0]
        completed = []
        partial = []
        for day in sorted(common):
            if day.strftime("%Y-%m") != month:
                continue
            checks = []
            for name, spec in rules["sheets"].items():
                cached_values = sheet_dates[name][day]
                for col in spec["required_values"]:
                    idx = column_index_from_string(col) - 1
                    value = cached_values[idx] if idx < len(cached_values) else None
                    checks.append(_valid_import_number(value))
            if all(checks):
                completed.append(day)
            elif any(checks):
                partial.append(day.isoformat())
        if not completed:
            raise ValueError("未识别到实际已完成日期；请检查公式缓存、购物金、品类及会员数据")
        first = date.fromisoformat(month + "-01")
        end = max(completed)
        missing = [d.isoformat() for d in dates_between(first, end) if d not in completed]
        return {
            "month": month,
            "completed_dates": [d.isoformat() for d in completed],
            "through_date": end.isoformat(),
            "missing_dates": missing,
            "partial_dates": [d for d in partial if d <= end.isoformat()],
            "provenance": "uploaded_report",
            "independently_recalculable": False,
        }
    finally:
        cached.close()


def workbook_headers(path: Path) -> dict[str, list[str]]:
    rules = continuous_rules()
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        result = {}
        for name, spec in rules["sheets"].items():
            rows = list(workbook[name].iter_rows(max_row=spec["first_row"] - 1, values_only=True))
            result[name] = [
                " / ".join(
                    dict.fromkeys(
                        str(row[index]).replace("\n", " ")
                        for row in rows
                        if index < len(row) and row[index] is not None
                    )
                )
                or get_column_letter(index + 1)
                for index in range(rules["output_columns"][name])
            ]
        return result
    finally:
        workbook.close()


def workbook_number_formats(path: Path) -> dict[str, list[str]]:
    workbook = load_workbook(path, read_only=True, data_only=False)
    try:
        rules = continuous_rules()
        return {
            name: [
                workbook[name].cell(spec["first_row"], col).number_format or "General"
                for col in range(1, rules["output_columns"][name] + 1)
            ]
            for name, spec in rules["sheets"].items()
        }
    finally:
        workbook.close()


def project_cumulative(
    target: Path,
    days: dict[str, Any],
    headers: dict[str, list[str]],
    formats: dict[str, list[str]] | None = None,
    *,
    continuation: dict[str, Any] | None = None,
) -> None:
    """Project checked, cached daily values; no duplicate business calculation."""
    workbook = Workbook()
    initial = workbook.active
    assert initial is not None
    workbook.remove(initial)
    for name, labels in headers.items():
        sheet = workbook.create_sheet(name)
        sheet.append(["报告日期", "月份状态", "来源", "记录版本", *labels])
        for day, record in sorted(days.items()):
            values = record["snapshot"][name]
            # The cumulative view is a configured projection, not the source workbook.
            # Business templates may have additional columns; the full original workbook
            # and full daily snapshots remain in the continuation archive.
            values = values[: len(labels)]
            sheet.append(
                [
                    date.fromisoformat(day),
                    "待重建"
                    if record.get("status") == "needs_rebuild"
                    else (
                        "已生成·待处理"
                        if record.get("pending_metrics")
                        or any(
                            issue.get("pending") and not is_out_of_scope_legacy_issue(issue)
                            for issue in record.get("issues", [])
                        )
                        else "已完成"
                    ),
                    {"uploaded_report": "上传日报", "collected_sources": "已核验来源"}.get(
                        record["provenance"], record["provenance"]
                    ),
                    record["version"],
                    *values,
                ]
            )
            sheet.cell(sheet.max_row, 1).number_format = "yyyy-mm-dd"
            for index, fmt in enumerate((formats or {}).get(name, []), start=5):
                sheet.cell(sheet.max_row, index).number_format = fmt
        sheet.freeze_panes = "E2"
        sheet.auto_filter.ref = sheet.dimensions
        for cell in sheet[1]:
            cell.font = Font(bold=True, color="FFFFFF")
            cell.fill = PatternFill("solid", fgColor="18385A")
            cell.alignment = Alignment(wrap_text=True, vertical="top")
        sheet.row_dimensions[1].height = 76
        for col in range(1, sheet.max_column + 1):
            sheet.column_dimensions[get_column_letter(col)].width = 18 if col <= 3 else 22
        sheet.column_dimensions["A"].width = 14
        sheet.column_dimensions["D"].width = 35
        # Write all externally supplied strings as data, including formula-like labels.
        for row in sheet:
            for cell in row:
                if isinstance(cell.value, str):
                    cell.data_type = "s"
    if continuation is not None:
        attach_continuation(workbook, continuation)
    workbook.save(target)
    workbook.close()


def _literal_input_formula(value: Any) -> bool:
    """Only numeric arithmetic in explicitly cleared input columns is old input."""
    if not isinstance(value, str) or not value.startswith("="):
        return False
    try:
        tokens = Tokenizer(value).items
    except TokenizerError:
        return False
    has_number = False
    for token in tokens:
        if token.type == "OPERAND" and token.subtype == "NUMBER":
            has_number = True
        elif token.type in {"PAREN", "WHITE-SPACE"}:
            continue
        elif token.type.startswith("OPERATOR-") and token.value in {"+", "-", "*", "/", "^", "%"}:
            continue
        else:
            return False
    return has_number


def generate_month(source: Path, target: Path, month: str, previous_fans: Any) -> dict[str, Any]:
    """Known template has 31 reserved slots. Unknown structure fails to manual-template input."""
    rules = continuous_rules()
    first = date.fromisoformat(month + "-01")
    length = calendar.monthrange(first.year, first.month)[1]
    if not isinstance(previous_fans, (int, float)) or previous_fans < 0:
        raise ValueError("上月末粉丝依据缺失，请上传新月模板")
    workbook = load_workbook(source)
    try:
        original_formulas = {
            (sheet.title, cell.coordinate): cell.value
            for sheet in workbook
            for row in sheet
            for cell in row
            if cell.data_type == "f"
        }
        repair_legacy_formulas(workbook)
        literal_inputs = {
            (name, f"{col}{row}")
            for name, columns in rules["month_clear_columns"].items()
            for col in columns
            for row in range(
                rules["sheets"][name]["first_row"], rules["sheets"][name]["first_row"] + 31
            )
            if _literal_input_formula(workbook[name][f"{col}{row}"].value)
        }
        for name, spec in rules["sheets"].items():
            sheet = workbook[name]
            begin, slots = spec["first_row"], spec["slots"]
            old_first = excel_value_to_date(sheet.cell(begin, 1).value)
            if old_first is None or old_first.day != 1 or sheet.max_row < begin + slots - 1:
                raise ValueError(f"模板结构不兼容：{name}，请上传新月模板")
            old_length = calendar.monthrange(old_first.year, old_first.month)[1]
            if any(
                excel_value_to_date(sheet.cell(begin + n, 1).value) != old_first + timedelta(days=n)
                for n in range(old_length)
            ):
                raise ValueError(f"模板日期结构不兼容：{name}，请上传新月模板")
            for header_row in sheet.iter_rows(max_row=begin - 1):
                for header in header_row:
                    if header.value == f"Y{old_first.year % 100:02}":
                        header.value = f"Y{first.year % 100:02}"
                    elif header.value == f"Y{(old_first.year - 1) % 100:02}":
                        header.value = f"Y{(first.year - 1) % 100:02}"
            # Rebuild daily formula slots from the last actual day, whose formulas already
            # follow normal relative references. This also restores 29/30/31 after February.
            formula_row = begin + old_length - 1
            blueprint = [
                (
                    c.column,
                    c.value,
                    c.coordinate,
                    copy(c.font),
                    copy(c.fill),
                    copy(c.border),
                    copy(c.alignment),
                    c.number_format,
                    copy(c.protection),
                )
                for c in sheet[formula_row]
                if not isinstance(c, MergedCell)
            ]
            for offset in range(31):
                row = begin + offset
                for col, value, origin, font, fill, border, align, fmt, protection in blueprint:
                    out = sheet.cell(row, col)
                    if isinstance(out, MergedCell):
                        raise ValueError("日期预留区包含合并单元格，请上传新月模板")
                    out.font, out.fill, out.border = copy(font), copy(fill), copy(border)
                    out.alignment, out.number_format = copy(align), fmt
                    out.protection = copy(protection)
                    # Existing rows may have their own formulas. Only extend the
                    # last real day's pattern into previously unused day slots.
                    if out.data_type != "f":
                        out.value = (
                            Translator(value, origin=origin).translate_formula(out.coordinate)
                            if offset >= old_length
                            and isinstance(value, str)
                            and value.startswith("=")
                            else None
                        )
                for cell in sheet[row]:
                    if isinstance(cell, MergedCell):
                        continue
                    if cell.comment and cell.comment.author == "碧柔日报":
                        cell.comment = None
                    if cell.column == 1:
                        cell.value = first + timedelta(days=offset) if offset < length else None
                        cell.number_format = "yyyy-mm-dd"
                    elif get_column_letter(cell.column) in rules["month_clear_columns"].get(
                        name, []
                    ) and _literal_input_formula(cell.value):
                        cell.value = None
                    elif cell.data_type != "f":
                        cell.value = None
                    elif "/" in cell.value and not cell.value.upper().startswith(
                        ("=IFERROR(", "=IF(")
                    ):
                        # Explicit month rule: missing monthly targets/prior-year inputs stay blank.
                        cell.value = "=IFERROR(" + cell.value[1:] + ',"")'
                for col in rules["month_clear_columns"].get(name, []):
                    if sheet[f"{col}{row}"].data_type != "f" or _literal_input_formula(
                        sheet[f"{col}{row}"].value
                    ):
                        sheet[f"{col}{row}"] = None
                if name != "洁面" and offset < length:
                    sheet.cell(row, 2, f'="Week "&WEEKNUM(A{row},2)')
            weeks = sorted(
                {
                    (
                        (first + timedelta(days=n)).timetuple().tm_yday
                        + date(first.year, 1, 1).weekday()
                        - 1
                    )
                    // 7
                    + 1
                    for n in range(length)
                }
            )
            weekly_index = 0
            for row in rules["weekly_labels"].get(name, []):
                if name in ("防晒", "卸妆"):
                    formulas = [
                        cell.value for cell in sheet[row]
                        if isinstance(cell.value, str) and cell.value.startswith("=")
                    ]
                    if not any(formula.upper().startswith("=SUMIFS(") for formula in formulas):
                        label = sheet.cell(row, 2)
                        if isinstance(label.value, str) and re.fullmatch(
                            r"\s*Week\s+\d+\s*", label.value, re.IGNORECASE
                        ):
                            label.value = (
                                "月构成比" if any("$E$4" in f.upper() for f in formulas) else None
                            )
                        continue
                sheet.cell(row, 2).value = (
                    f"Week {weeks[weekly_index]}" if weekly_index < len(weeks) else None
                )
                weekly_index += 1
        member = workbook["粉丝&会员"]
        seed = rules["fans_seed"]["row"]
        member.cell(seed, 1, first - timedelta(days=1))
        member.cell(seed, 1).number_format = "yyyy-mm-dd"
        member.cell(seed, 5, previous_fans)
        member.cell(seed, 23, "月初粉丝依据（上月末）")
        member.cell(3, 7, f"=E3-E{seed}")
        sku = workbook[rules["sku"]["sheet"]]
        if sku["AM1"].value != "TOTAL" or excel_value_to_date(sku["H1"].value) is None:
            raise ValueError("SKU日期结构不兼容，请上传新月模板")
        for offset in range(31):
            col = rules["sku"]["first_column"] + offset
            sku.cell(1, col).value = first + timedelta(days=offset) if offset < length else None
            sku.cell(1, col).number_format = "yyyy-mm-dd"
            for row in range(2, sku.max_row + 1):
                cell = sku.cell(row, col)
                if cell.data_type != "f":
                    cell.value = None
        for row in range(2, sku.max_row + 1):
            purchase = sku[f"{rules['sku']['purchase_column']}{row}"]
            if purchase.data_type != "f":
                purchase.value = None
        # Preserve the existing cross-row numerator; only define the empty-month case.
        for address, spec in rules.get("empty_month_turnover", {}).items():
            cell = sku[address]
            if cell.value is None:
                continue
            if cell.value == spec["formula"]:
                cell.value = spec["guarded"]
            elif cell.value != spec["guarded"]:
                raise ValueError(f"SKU销售明细!{address}公式不兼容，请核对模板")
        for name in rules["source_sheets"]:
            sheet = workbook[name]
            for row in sheet.iter_rows(min_row=2):
                for cell in row:
                    if not isinstance(cell, MergedCell) and cell.data_type != "f":
                        cell.value = None
        if "AIPL" in workbook:
            sheet = workbook["AIPL"]
            for offset in range(31):
                sheet.cell(1, offset + 2).value = (
                    first + timedelta(days=offset) if offset < length else None
                )
                for row in range(2, sheet.max_row + 1):
                    if (
                        not isinstance(sheet.cell(row, offset + 2), MergedCell)
                        and sheet.cell(row, offset + 2).data_type != "f"
                    ):
                        sheet.cell(row, offset + 2).value = None
            sheet["A1"] = first.year
        calc = workbook["数据源-单品计算"]
        calc["L5"] = first
        calc["L5"].number_format = "yyyy-mm-dd"
        mail_rule = rules["mail_calendar"]
        mail = workbook[mail_rule["sheet"]]
        original = mail_rule["first_row"] + old_length - 1
        formulas = [
            (col, mail.cell(original, col).value, mail.cell(original, col).coordinate)
            for col in range(4, 8)
        ]
        mail["C4"] = "='数据源-单品计算'!$L$5"
        if mail["E5"].data_type != "f":
            mail["E5"] = None  # monthly input target is not carried forward
        for offset in range(31):
            row = mail_rule["first_row"] + offset
            mail.cell(row, 2).value = first + timedelta(days=offset) if offset < length else None
            mail.cell(row, 2).number_format = "yyyy-mm-dd"
            if mail.cell(row, 3).data_type != "f":
                mail.cell(row, 3).value = None
            for col, value, origin in formulas:
                if mail.cell(row, col).data_type == "f":
                    continue
                mail.cell(row, col).value = (
                    Translator(value, origin=origin).translate_formula(
                        mail.cell(row, col).coordinate
                    )
                    if offset < length and isinstance(value, str) and value.startswith("=")
                    else None
                )
        for name, ranges in rules["month_formula_guards"].items():
            if name == "AIPL" and name not in workbook:
                continue  # AIPL is optional in the supported template contract.
            for area in ranges:
                for cells in workbook[name][area if ":" in area else area + ":" + area]:
                    for cell in cells:
                        value = cell.value
                        if (
                            cell.data_type == "f"
                            and isinstance(value, str)
                            and "#REF!" not in value
                            and not value.upper().startswith(("=IFERROR(", "=IF("))
                        ):
                            cell.value = "=IFERROR(" + value[1:] + ',"")'
        lost = [
            f"{name}!{address}"
            for name, address in original_formulas.keys() - literal_inputs
            if workbook[name][address].data_type != "f"
        ]
        if lost:
            raise ValueError("换月导致公式丢失，已停止保存：" + "、".join(lost[:10]))
        # Month metadata lives in the ledger, not an invented inventory timestamp.
        workbook.save(target)
    finally:
        workbook.close()
    return {
        "month": month,
        "stock_snapshot_date": None,
        "pending_manual": ["采购", "目标", "往年数据", "AIPL", "内容", "其他未接入字段"],
        "previous_fans": previous_fans,
        "month_rules_version": rules["version"],
        "cleared_literal_input_cells": sorted(f"{name}!{cell}" for name, cell in literal_inputs),
    }


def imported_snapshots(path: Path, dates: list[str]) -> dict[str, Any]:
    wanted = set(dates)
    result: dict[str, Any] = {day: {} for day in dates}
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        for name, spec in continuous_rules()["sheets"].items():
            for row in workbook[name].iter_rows(values_only=True):
                day = excel_value_to_date(row[spec["date_column"] - 1])
                if day and day.isoformat() in wanted:
                    key = day.isoformat()
                    if name in result[key]:
                        raise ValueError(f"{name}日期重复：{key}")
                    result[key][name] = [
                        value.isoformat() if isinstance(value, (date, datetime)) else value
                        for value in row
                    ]
        if any(set(r) != set(continuous_rules()["sheets"]) for r in result.values()):
            raise ValueError("上传日报的日期行不完整")
        sku = workbook["SKU销售明细"]
        for col, cell in enumerate(sku[1], start=1):
            day = excel_value_to_date(cell.value)
            if day and day.isoformat() in wanted:
                result[day.isoformat()]["__sku_day__"] = [
                    [str(row[5]), row[col - 1]]
                    for row in sku.iter_rows(min_row=2, values_only=True)
                    if len(row) >= col and row[5] not in (None, "")
                ]
        for snapshot in result.values():
            fields = {
                name: {
                    key: snapshot[name][col - 1] if col <= len(snapshot[name]) else None
                    for key, col in identity_fields(workbook[name]).items()
                }
                for name in CATEGORY_SHEETS
                if any(
                    str(c.value or "").replace(" ", "") == "销售额TTL" for c in workbook[name][2]
                )
            }
            if fields:
                snapshot["__fields__"] = fields
        return result
    finally:
        workbook.close()


def validate_new_month(source: Path, target: Path, month: str) -> None:
    """Whole-template engine gate before dispatching any merchant collection."""
    first = date.fromisoformat(month + "-01")
    last = first.replace(day=calendar.monthrange(first.year, first.month)[1])
    validate_range_template(target, dates_between(first, last))
    recalculate_workbook(target)
    validate_formula_caches(target)
    issues = audit_calculated_formula_errors(target, baseline_path=source)
    if issues:
        raise ValueError(
            "换月重算核验失败，请上传新月模板："
            + "；".join(f"{item.location} {item.message}" for item in issues[:3])
        )


def seed_previous_month_day(path: Path, first: date, expected: Any) -> None:
    """Manual template fallback must also supply a provable month-opening fans value."""
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        sheet = workbook["粉丝&会员"]
        row = find_date_row(sheet, first - timedelta(days=1))
        if sheet.cell(row, 5).value != expected:
            raise ValueError("新月模板月初粉丝依据与上月末不符")
    finally:
        workbook.close()

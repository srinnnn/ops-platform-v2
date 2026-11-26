"""Date-range admission and independent checkpoint comparisons (no business formulas)."""

from __future__ import annotations

import hashlib
from collections import Counter
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import yaml
from openpyxl import load_workbook
from openpyxl.utils.cell import column_index_from_string

from ..adapters.audit.json_store import write_json_atomic as write_json_atomic
from ..adapters.excel.formula_cache import validate_formula_caches
from ..adapters.excel.formula_repair import excel_value_to_date
from ..adapters.excel.semantic_snapshot import CATEGORY_SHEETS, identity_fields
from .pipeline import CONFIG_ROOT


def range_dates(start: date, end: date) -> list[date]:
    if end < start:
        raise ValueError("结束日期不能早于开始日期")
    if (start.year, start.month) != (end.year, end.month):
        raise ValueError("暂不支持跨月，请按月份分别制作")
    return [start + timedelta(days=offset) for offset in range((end - start).days + 1)]


def file_hash(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def calculation_fingerprint() -> str:
    package = Path(__file__).resolve().parents[1]
    paths = sorted(package.rglob("*.py")) + sorted(CONFIG_ROOT.glob("*.yaml"))
    digest = hashlib.sha256()
    for path in paths:
        digest.update(
            str(
                path.relative_to(package)
                if path.is_relative_to(package)
                else Path("config") / path.name
            ).encode()
        )
        digest.update(path.read_bytes())
    return digest.hexdigest()


def _anchors() -> dict[str, str]:
    return dict(
        yaml.safe_load((CONFIG_ROOT / "template_contract.yaml").read_text(encoding="utf-8"))[
            "date_anchors"
        ]
    )


def inspect_range_template(template: Path) -> dict[str, Any]:
    """Read actual, unique date anchors; never infer coverage from the filename."""
    workbook = load_workbook(template, read_only=True, data_only=False)
    try:
        supported: set[date] | None = None
        for name, column in _anchors().items():
            if name not in workbook:
                raise ValueError(f"模板缺少工作表：{name}，请更换完整日报模板")
            sheet = workbook[name]
            index = sheet[column + "1"].column
            counts = Counter(
                day
                for row in sheet.iter_rows(min_col=index, max_col=index, values_only=True)
                if (day := excel_value_to_date(row[0])) is not None
            )
            unique = {day for day, count in counts.items() if count == 1}
            supported = unique if supported is None else supported & unique
        if not supported:
            raise ValueError("模板各日报表没有共同的唯一日期，请更换匹配月份的完整模板")
        if "数据源-店铺" not in workbook:
            raise ValueError("模板缺少工作表：数据源-店铺，请更换完整日报模板")
        filled = {
            day
            for row in workbook["数据源-店铺"].iter_rows(min_row=2, max_col=1, values_only=True)
            if (day := excel_value_to_date(row[0])) is not None
        }
        dates = sorted(supported)
        return {
            "min_date": dates[0].isoformat(),
            "max_date": dates[-1].isoformat(),
            "supported_dates": [day.isoformat() for day in dates],
            "filled_dates": [day.isoformat() for day in sorted(filled & supported)],
            "available_dates": [day.isoformat() for day in dates if day not in filled],
        }
    finally:
        workbook.close()


def validate_range_template(template: Path, days: list[date]) -> None:
    workbook = load_workbook(template, read_only=True, data_only=False)
    try:
        for name, column in _anchors().items():
            worksheet = workbook[name]
            dates = [
                excel_value_to_date(row[0].value)
                for row in worksheet.iter_rows(
                    min_col=worksheet[column + "1"].column, max_col=worksheet[column + "1"].column
                )
            ]
            for day in days:
                if dates.count(day) != 1:
                    valid = sorted(value for value in dates if value is not None)
                    coverage = (
                        f"{valid[0].isoformat()} 至 {valid[-1].isoformat()}"
                        if valid
                        else "无有效日期"
                    )
                    raise ValueError(
                        f"模板日期不适用：{name} 未唯一包含 {day.isoformat()}；"
                        f"该表日期范围为 {coverage}。请调整区间或更换匹配月份的模板，"
                        "系统不会自动扩展日期或改写公式"
                    )
        existing = {
            excel_value_to_date(row[0])
            for row in workbook["数据源-店铺"].iter_rows(min_row=2, max_col=1, values_only=True)
        }
        duplicates = [day.isoformat() for day in days if day in existing]
        if duplicates:
            raise ValueError("模板已填写这些日期，请调整范围：" + "、".join(duplicates))
    finally:
        workbook.close()


def date_snapshot(path: Path, day: date) -> dict[str, Any]:
    workbook = load_workbook(path, read_only=True, data_only=True)
    result: dict[str, Any] = {}
    try:
        for name, column in _anchors().items():
            worksheet = workbook[name]
            index = column_index_from_string(column) - 1
            for row in worksheet.iter_rows(values_only=True):
                if excel_value_to_date(row[index]) == day:
                    result[name] = [
                        value.isoformat() if isinstance(value, (date, datetime)) else value
                        for value in row
                    ]
                    break
            else:
                raise ValueError(f"{name} 缺少日期 {day}")
        sku = workbook["SKU销售明细"]
        columns = [
            index
            for index, cell in enumerate(sku[1], start=1)
            if excel_value_to_date(cell.value) == day
        ]
        if len(columns) != 1:
            raise ValueError(f"SKU销售明细缺少唯一日期 {day}")
        col = columns[0]
        result["__sku_day__"] = [
            [str(row[5]), row[col - 1]]
            for row in sku.iter_rows(min_row=2, values_only=True)
            if len(row) >= col and row[5] not in (None, "")
        ]
        fields = {
            name: {
                key: result[name][col - 1] if col <= len(result[name]) else None
                for key, col in identity_fields(workbook[name]).items()
            }
            for name in CATEGORY_SHEETS
            if name in result
            and any(str(c.value or "").replace(" ", "") == "销售额TTL" for c in workbook[name][2])
        }
        if fields:
            result["__fields__"] = fields
        return result
    finally:
        workbook.close()


def verify_range_result(
    path: Path,
    snapshots: dict[str, dict[str, Any]],
    *,
    allow_registered_blank_repairs: bool = False,
) -> list[dict[str, Any]]:
    validate_formula_caches(path)
    workbook = load_workbook(path, read_only=True, data_only=True)
    formulas = (
        load_workbook(path, read_only=False, data_only=False)
        if (allow_registered_blank_repairs)
        else None
    )
    rules = yaml.safe_load((CONFIG_ROOT / "template_contract.yaml").read_text("utf-8"))[
        "formula_policy"
    ]["authorized_repairs"]
    repairs: list[dict[str, Any]] = []
    try:
        for sheet, column in _anchors().items():
            worksheet = workbook[sheet]
            date_index = column_index_from_string(column) - 1
            seen: set[str] = set()
            for row_number, row in enumerate(worksheet.iter_rows(values_only=True), 1):
                row_day = excel_value_to_date(row[date_index])
                if row_day is None or row_day.isoformat() not in snapshots:
                    continue
                day = row_day.isoformat()
                if day in seen:
                    raise ValueError(f"多日最终核验失败：{sheet} 日期{day}重复")
                seen.add(day)
                values = snapshots[day][sheet]
                received = [
                    value.isoformat() if isinstance(value, (date, datetime)) else value
                    for value in row
                ]
                fields = snapshots[day].get("__fields__", {}).get(sheet)
                if fields is not None:
                    current_fields = {
                        key: received[col - 1] if col <= len(received) else None
                        for key, col in identity_fields(worksheet).items()
                    }
                    for key in fields.keys() | current_fields.keys():
                        before, after = fields.get(key), current_fields.get(key)
                        if before == after or before in (None, "") and after in (None, ""):
                            continue
                        if (
                            isinstance(before, (int, float))
                            and not isinstance(before, bool)
                            and isinstance(after, (int, float))
                            and not isinstance(after, bool)
                            and abs(Decimal(str(before)) - Decimal(str(after))) <= Decimal("0.01")
                        ):
                            continue
                        # Registered historical AP repair still needs the original
                        # coordinate-based independent-ratio check below.
                        if (
                            allow_registered_blank_repairs
                            and sheet == "防晒"
                            and before in (None, "")
                        ):
                            col = identity_fields(worksheet).get(key)
                            if col == 42:
                                continue
                        raise ValueError(f"多日最终核验失败：{day} {sheet} {key} 发生变化")
                    # Check registered blank repairs below only when column layout is unchanged.
                    if all(
                        fields.get(k) == current_fields.get(k)
                        or fields.get(k) in (None, "")
                        and current_fields.get(k) in (None, "")
                        for k in fields.keys() | current_fields.keys()
                    ):
                        continue
                for index in range(max(len(values), len(received))):
                    before = values[index] if index < len(values) else None
                    after = received[index] if index < len(received) else None
                    numeric = isinstance(before, (float, int)) and isinstance(after, (float, int))
                    matches = (
                        abs(Decimal(str(before)) - Decimal(str(after))) <= Decimal("0.01")
                        if numeric
                        else before == after or (before in (None, "") and after in (None, ""))
                    )
                    if not matches and before in (None, "") and formulas is not None:
                        for rule in rules:
                            if (
                                rule.get("sheet") != sheet
                                or not rule.get("blank_history_ratio")
                                or column_index_from_string(rule["column"]) != index + 1
                            ):
                                continue
                            formula = rule["formula"].format(row=row_number)
                            if formulas[sheet].cell(row_number, index + 1).value != formula:
                                continue
                            n, d = [
                                column_index_from_string(c) - 1 for c in rule["blank_history_ratio"]
                            ]
                            if (
                                not all(isinstance(values[c], (int, float)) for c in (n, d))
                                or not values[d]
                                or not isinstance(after, (int, float))
                            ):
                                continue
                            expected = Decimal(str(values[n])) / Decimal(str(values[d]))
                            if abs(expected - Decimal(str(after))) <= Decimal("0.00000001"):
                                matches = True
                                repairs.append(
                                    {
                                        "date": day,
                                        "sheet": sheet,
                                        "cell": f"{rule['column']}{row_number}",
                                        "before": before,
                                        "after": after,
                                        "formula": formula,
                                    }
                                )
                    if not matches:
                        raise ValueError(f"多日最终核验失败：{day} {sheet} 第{index + 1}列发生变化")
            if seen != snapshots.keys():
                raise ValueError(f"多日最终核验失败：{sheet} 缺少范围内日期")
        sku = workbook["SKU销售明细"]
        for day, snapshot in snapshots.items():
            if "__sku_day__" not in snapshot:
                continue
            target = date.fromisoformat(day)
            columns = [
                index
                for index, cell in enumerate(sku[1], start=1)
                if excel_value_to_date(cell.value) == target
            ]
            if len(columns) != 1:
                raise ValueError(f"多日最终核验失败：SKU销售明细日期{day}不唯一")
            col = columns[0]
            current = [
                [str(row[5]), row[col - 1]]
                for row in sku.iter_rows(min_row=2, values_only=True)
                if len(row) >= col and row[5] not in (None, "")
            ]
            previous_skus = snapshot["__sku_day__"]
            old_keys = {str(item[0]) for item in previous_skus}
            old_values = sorted(
                (str(k), str(v) if v not in (None, "") else "") for k, v in previous_skus
            )
            current_values = sorted(
                (str(k), str(v) if v not in (None, "") else "")
                for k, v in current
                if str(k) in old_keys
            )
            new_history_values = [
                v for k, v in current if str(k) not in old_keys and v not in (None, "")
            ]
            if current_values != old_values or new_history_values:
                raise ValueError(f"多日最终核验失败：{day} SKU销量发生变化")
    finally:
        workbook.close()
        if formulas is not None:
            formulas.close()
    return repairs

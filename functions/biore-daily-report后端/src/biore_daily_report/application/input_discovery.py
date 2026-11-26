from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

import xlrd
import yaml
from openpyxl import load_workbook
from xlrd.biffh import XLRDError

from ..adapters.readers.common import header_index, normalized_text
from ..core.models import InputBundle
from .task_dictionary import i1_headers


class InputDiscoveryError(ValueError):
    pass


@dataclass(frozen=True)
class Candidate:
    path: Path
    kind: str


def _classify_xlsx(path: Path, contracts: dict[str, Any]) -> str | None:
    workbook = load_workbook(path, read_only=True, data_only=False)
    try:
        sheetnames = set(workbook.sheetnames)
        template_sheets = set(contracts["template"]["required_sheets"])
        if template_sheets.issubset(sheetnames):
            return "template"
        if contracts["i1_core_daily"]["sheet"] in sheetnames:
            worksheet = workbook[contracts["i1_core_daily"]["sheet"]]
            headers = [normalized_text(cell.value) for cell in next(worksheet.iter_rows())]
            if set(contracts["i1_core_daily"]["required_headers"]).issubset(header_index(i1_headers(headers))):
                return "i1_core_daily"
        active_sheet = workbook.active
        if active_sheet is None:
            return None
        headers = [normalized_text(cell.value) for cell in next(active_sheet.iter_rows())]
        first = headers[0] if headers else ""
        child_rule = contracts["i3_child_orders"]
        parent_rule = contracts["i4_parent_orders"]
        if (
            first == child_rule["first_header"]
            and active_sheet.max_column == child_rule["exact_columns"]
        ):
            return "i3_child_orders"
        if (
            first == parent_rule["first_header"]
            and active_sheet.max_column == parent_rule["exact_columns"]
        ):
            return "i4_parent_orders"
    finally:
        workbook.close()
    return None


def _classify_xls(path: Path, contracts: dict[str, Any]) -> str | None:
    book = xlrd.open_workbook(str(path), on_demand=True)
    try:
        sheet = book.sheet_by_index(0)
        rule = contracts["i2_item_rank"]
        row_index = int(rule["header_row"]) - 1
        headers = [normalized_text(value) for value in sheet.row_values(row_index)]
        required = set(rule["required_headers"])
        if sheet.ncols == int(rule["exact_columns"]) and required.issubset(header_index(headers)):
            return "i2_item_rank"
    finally:
        book.release_resources()
    return None


def discover_inputs(input_dir: Path, template: Path, config_path: Path) -> InputBundle:
    contracts = yaml.safe_load(config_path.read_text(encoding="utf-8"))
    candidates: dict[str, list[Path]] = {
        "i1_core_daily": [],
        "i2_item_rank": [],
        "i3_child_orders": [],
        "i4_parent_orders": [],
    }
    for path in sorted(input_dir.iterdir()):
        if not path.is_file() or path.name.startswith("~$") or path.resolve() == template.resolve():
            continue
        try:
            kind = (
                _classify_xlsx(path, contracts)
                if path.suffix.lower() == ".xlsx"
                else _classify_xls(path, contracts)
                if path.suffix.lower() == ".xls"
                else None
            )
        except (OSError, ValueError, KeyError, XLRDError):
            continue
        if kind in candidates:
            candidates[kind].append(path)
    errors: list[str] = []
    for kind, paths in candidates.items():
        if not paths:
            errors.append(f"缺少 {kind}")
        elif len(paths) > 1:
            errors.append(f"{kind} 识别到多个文件：{', '.join(path.name for path in paths)}")
    if errors:
        raise InputDiscoveryError("；".join(errors))
    return InputBundle(
        template=template.resolve(),
        i1_core_daily=candidates["i1_core_daily"][0].resolve(),
        i2_item_rank=candidates["i2_item_rank"][0].resolve(),
        i3_child_orders=candidates["i3_child_orders"][0].resolve(),
        i4_parent_orders=candidates["i4_parent_orders"][0].resolve(),
    )

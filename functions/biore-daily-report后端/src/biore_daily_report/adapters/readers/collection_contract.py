"""Validate collection structure and every row's date before accepting the archive."""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import Any

import xlrd
from openpyxl import load_workbook

from .common import as_date, header_index, normalized_text, require_headers
from .item_rank_reader import _xls_date


def validate_collection_file(path: Path, spec: dict[str, Any], report_date: date) -> None:
    rows: list[list[Any]]
    verified_empty = False
    if path.suffix == ".xls":
        book = xlrd.open_workbook(str(path), on_demand=True)
        try:
            sheet = book.sheet_by_index(0)
            rows = [
                list(sheet.row_values(row)) for row in range(spec["header_row"] - 1, sheet.nrows)
            ]
            date_index = header_index(rows[0])[spec["date_header"]]
            for row in rows[1:]:
                row[date_index] = _xls_date(row[date_index], book.datemode)
            width = sheet.ncols
        finally:
            book.release_resources()
    else:
        workbook = load_workbook(path, read_only=True, data_only=True)
        try:
            worksheet = workbook[spec["sheet"]] if spec.get("sheet") else workbook.active
            if worksheet is None:
                raise ValueError("报表缺少工作表")
            rows = [
                list(row)
                for row in worksheet.iter_rows(
                    min_row=spec["header_row"],
                    values_only=True,
                )
            ]
            width = worksheet.max_column
            if spec.get("code") == "I4" and "_i4_json_evidence" in workbook:
                verified_empty = list(next(
                    workbook["_i4_json_evidence"].iter_rows(values_only=True)
                )) == ["validated-json-v1", report_date.isoformat(), 0]
        finally:
            workbook.close()
    if width < spec.get("minimum_columns", 0) or (
        spec.get("exact_columns") and width != spec["exact_columns"]
    ):
        raise ValueError(f"{path.name}列数与来源契约不一致")
    if not rows:
        raise ValueError("报表为空")
    headers = [normalized_text(value) for value in rows[0]]
    if spec.get("first_header") and headers[0] != spec["first_header"]:
        raise ValueError("报表首列不符合契约")
    index = header_index(headers)
    require_headers(index, spec["required_headers"], path)
    date_index = index[spec["date_header"]]
    matches = 0
    for excel_row, row in enumerate(rows[1:], start=spec["header_row"] + 1):
        if not any(value not in (None, "") for value in row):
            continue
        current = as_date(row[date_index], spec["date_header"], excel_row)
        if current == report_date:
            matches += 1
        elif spec["date_policy"] == "single_day":
            raise ValueError("报表包含非报告日记录")
    if (not matches and not verified_empty) or (
        spec["date_policy"] == "contains_day" and matches != 1
    ):
        raise ValueError("报告日记录缺失或核心日报日期不唯一")

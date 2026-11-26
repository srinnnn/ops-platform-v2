"""Identify ambiguous display rows without changing the template or order calculation."""

from pathlib import Path
from typing import Any

from openpyxl import load_workbook


def duplicate_sku_rows(workbook: Any) -> dict[str, list[int]]:
    rows: dict[str, list[int]] = {}
    for index, values in enumerate(
        workbook["SKU销售明细"].iter_rows(min_row=2, max_col=6, values_only=True), start=2
    ):
        if values[5] not in (None, ""):
            rows.setdefault(str(values[5]).strip(), []).append(index)
    return {code: positions for code, positions in rows.items() if len(positions) > 1}


def template_duplicate_skus(path: Path) -> dict[str, list[int]]:
    workbook = load_workbook(path, read_only=True, data_only=False)
    try:
        return duplicate_sku_rows(workbook)
    finally:
        workbook.close()

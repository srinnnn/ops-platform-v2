from __future__ import annotations

import shutil
from datetime import date
from pathlib import Path

import yaml
from openpyxl import load_workbook
from openpyxl.worksheet.worksheet import Worksheet

from ..adapters.excel.formula_repair import excel_value_to_date, find_date_row
from ..adapters.excel.template_guard import sha256_file
from ..adapters.excel.workbook_writer import category_output_columns, save_workbook_atomic


def _date_rows(worksheet: Worksheet, column: int, report_date: date) -> tuple[list[int], int]:
    last_row = worksheet.max_row
    matches = [
        row for row in range(2, last_row + 1)
        if excel_value_to_date(worksheet.cell(row, column).value) == report_date
    ]
    return matches, last_row


def _delete_contiguous_date_rows(worksheet: Worksheet, column: int, report_date: date) -> None:
    matches, last_row = _date_rows(worksheet, column, report_date)
    if not matches:
        raise ValueError(f"{worksheet.title} 未找到 {report_date.isoformat()} 数据")
    expected = list(range(matches[0], matches[-1] + 1))
    if matches != expected:
        raise ValueError(
            f"{worksheet.title} 的 {report_date.isoformat()} 数据不连续，拒绝删除；"
            f"匹配行={matches[0]}-{matches[-1]}，末行={last_row}"
        )
    # 只清内容，不删除行或移动公式引用；输入写入阶段会重新组织源数据。
    for row in worksheet.iter_rows(min_row=matches[0], max_row=matches[-1]):
        for cell in row:
            cell.value = None


def prepare_golden_template(
    source: Path, target: Path, report_date: date, business_rules: Path,
) -> tuple[str, str]:
    """Create a disposable prior-state template from a completed report copy."""
    if target.exists():
        raise FileExistsError("黄金样本基线目标已存在，禁止覆盖")
    source_hash = sha256_file(source)
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)
    rules = yaml.safe_load(business_rules.read_text(encoding="utf-8"))
    groups = {name: set(values) for name, values in rules["category_groups"].items()}

    workbook = load_workbook(target, data_only=False)
    try:
        _delete_contiguous_date_rows(workbook["数据源-店铺"], 1, report_date)
        _delete_contiguous_date_rows(workbook["数据源-订单"], 18, report_date)
        _delete_contiguous_date_rows(workbook["销售明细"], 1, report_date)

        daily = workbook["日報"]
        daily_row = find_date_row(daily, report_date)
        for column in (17, 18):
            daily.cell(daily_row, column).value = None

        member = workbook["粉丝&会员"]
        member_row = find_date_row(member, report_date)
        for first, last in ((5, 6), (10, 15), (18, 22)):
            for column in range(first, last + 1):
                member.cell(member_row, column).value = None

        for sheet_name in ("防晒", "卸妆", "洁面"):
            worksheet = workbook[sheet_name]
            target_row = find_date_row(worksheet, report_date)
            headers = [
                str(worksheet.cell(3, column).value or "").strip()
                for column in range(1, worksheet.max_column + 1)
            ]
            for amount_column, quantity_column in category_output_columns(
                headers, groups[sheet_name],
            ).values():
                worksheet.cell(target_row, amount_column).value = None
                worksheet.cell(target_row, quantity_column).value = None

        workbook["数据源-单品计算"]["L5"].value = None
        save_workbook_atomic(workbook, target)
    finally:
        workbook.close()

    if sha256_file(source) != source_hash:
        raise RuntimeError("生成黄金样本基线时源日报发生变化")
    return source_hash, sha256_file(target)

from __future__ import annotations

from pathlib import Path

from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill
from openpyxl.utils import get_column_letter

from ...core.models import Issue


def write_exception_workbook(issues: list[Issue], path: Path) -> None:
    workbook = Workbook()
    worksheet = workbook.active
    if worksheet is None:
        raise RuntimeError("无法建立异常清单工作表")
    worksheet.title = "异常清单"
    headers = ["序号", "严重度", "代码", "说明", "位置", "源文件", "源Sheet", "源行", "业务主键"]
    worksheet.append(headers)
    for index, issue in enumerate(issues, start=1):
        source = issue.source
        worksheet.append(
            [
                index,
                issue.severity.value,
                issue.code,
                issue.message,
                issue.location,
                source.file if source else None,
                source.sheet if source else None,
                source.row if source else None,
                source.business_key if source else None,
            ]
        )
        for cell in worksheet[worksheet.max_row]:
            if isinstance(cell.value, str):
                cell.data_type = "s"
    header_fill = PatternFill("solid", fgColor="17324D")
    for cell in worksheet[1]:
        cell.fill = header_fill
        cell.font = Font(color="FFFFFF", bold=True)
    widths = [8, 12, 38, 70, 28, 65, 24, 10, 28]
    for column, width in enumerate(widths, start=1):
        worksheet.column_dimensions[get_column_letter(column)].width = width
    worksheet.freeze_panes = "A2"
    worksheet.auto_filter.ref = worksheet.dimensions
    path.parent.mkdir(parents=True, exist_ok=True)
    workbook.save(path)

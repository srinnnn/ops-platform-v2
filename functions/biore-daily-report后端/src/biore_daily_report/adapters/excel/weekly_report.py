"""Offline cross-month weekly formulas, in the existing category summary areas."""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import Any

from openpyxl import load_workbook
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.datavalidation import DataValidation

from ...core.report_periods import week_calendar, week_number
from .semantic_snapshot import CATEGORY_SHEETS, category_fields, semantic_snapshot

DATA = "_biore_weekly"


def add_weekly_views(path: Path, days: dict[str, Any]) -> dict[str, list[str]]:
    if not days:
        return {}
    # Older imported records remain source-labelled; do not infer SKU amount from retail prices.
    semantic = {}
    for day, record in days.items():
        if record.get("status") == "needs_rebuild":
            continue
        values = record.get("semantic")
        if not values:
            source = Path(record["source"])
            values = semantic_snapshot(source, date.fromisoformat(day))
        semantic[day] = values
    if not semantic:
        raise ValueError("每日记录均待重建，周累计暂不可用；请先完成历史重建")
    book = load_workbook(path)
    changed: dict[str, list[str]] = {}
    try:
        if DATA in book:
            del book[DATA]
        data = book.create_sheet(DATA)
        data.sheet_state = "veryHidden"
        data.append(["日期", "品类", "指标", "数值", "来源有效", "周历键", "周一", "有原值"])
        for day, values in sorted(semantic.items()):
            pending = days[day].get("catalog_pending") or any(
                i.get("pending") for i in days[day].get("issues", [])
            )
            for name, fields in values.items():
                fields_complete = all(
                    isinstance(value, (int, float)) and not isinstance(value, bool)
                    for field, value in fields.items()
                    if field.startswith(("amount|", "quantity|"))
                )
                for field, value in fields.items():
                    valid = isinstance(value, (int, float)) and not isinstance(value, bool)
                    data.append(
                        [
                            date.fromisoformat(day),
                            name,
                            field,
                            value if valid else None,
                            int(valid and fields_complete and not pending),
                            None,
                            None,
                            int(valid),
                        ]
                    )
        bound = data.max_row
        years = [date.fromisoformat(d).year for d in semantic]
        calendar = [
            row for year in range(min(years) - 1, max(years) + 2) for row in week_calendar(year)
        ]
        for row, (year, week, week_start) in enumerate(calendar, 2):
            data.cell(row, 6, f"{year}|Week {week}")
            data.cell(row, 7, week_start)
        calendar_end = len(calendar) + 1
        latest = date.fromisoformat(max(semantic))
        for name in CATEGORY_SHEETS:
            sheet = book[name]
            fields = category_fields(sheet)
            # Select only real SUMIFS weekly rows. A percentage row with a stale Week
            # label is not a weekly row and must retain its formula and meaning.
            rows = [
                r
                for r in range(36, sheet.max_row + 1)
                if isinstance(sheet.cell(r, 2).value, str)
                and str(sheet.cell(r, 2).value).startswith("Week ")
                and any(
                    isinstance(c.value, str) and c.value.startswith("=SUMIFS(") for c in sheet[r]
                )
            ]
            if not rows:
                start = max(38, sheet.max_row + 3)
                rows = list(range(start, start + 5))
            summary_start = max(sheet.max_row + 3, max(rows) + 3)
            sheet.cell(summary_start, 1, "周累计范围与完整性（A列年份、B列周数可修改）")
            changed[name] = []
            years_validation = DataValidation(
                type="whole",
                operator="between",
                formula1=str(min(years) - 1),
                formula2=str(max(years) + 1),
            )
            sheet.add_data_validation(years_validation)
            week_validation = DataValidation(
                type="whole", operator="between", formula1="1", formula2="54"
            )
            sheet.add_data_validation(week_validation)
            for index, r in enumerate(rows):
                sheet.cell(r, 1, latest.year).number_format = '0"年"'
                sheet.cell(
                    r, 2, max(1, week_number(latest) - len(rows) + 1 + index)
                ).number_format = '"Week "0'
                years_validation.add(sheet.cell(r, 1))
                week_validation.add(sheet.cell(r, 2))
                # Helper dates live in the hidden data sheet, not in business target columns.
                helper = max(bound + 3, calendar_end + 3) + len(changed) * 20 + index
                start_cell = f"'{DATA}'!$I${helper}"
                data.cell(
                    helper,
                    9,
                    f"=IFERROR(INDEX($G$2:$G${calendar_end},MATCH('{name}'!A{r}&\"|Week \"&"
                    f"'{name}'!B{r},$F$2:$F${calendar_end},0)),\"\")",
                )
                sum_range = f"'{DATA}'!$D$2:$D${bound}"
                dates_range = f"'{DATA}'!$A$2:$A${bound}"
                category_range = f"'{DATA}'!$B$2:$B${bound}"
                metric_range = f"'{DATA}'!$C$2:$C${bound}"
                valid_range = f"'{DATA}'!$E$2:$E${bound}"
                present_range = f"'{DATA}'!$H$2:$H${bound}"
                base = (
                    f'{dates_range},">="&{start_cell},{dates_range},"<"&({start_cell}+7),'
                    f'{category_range},"{name}"'
                )
                for metric, col in fields.items():
                    criteria = base + f',{metric_range},"{metric}"'
                    sheet.cell(
                        r,
                        col,
                        (
                            f'=IF({start_cell}="","",IF(COUNTIFS({criteria},{present_range},1)=0,'
                            f'"",SUMIFS({sum_range},{criteria})))'
                        ),
                    )
                    changed[name].append(sheet.cell(r, col).coordinate)
                sheet.cell(r, 4, f'=IFERROR(E{r}/C{r},"")')
                sheet.cell(r, 7, f'=IFERROR(E{r}/F{r},"")')
                for metric, amount_col in fields.items():
                    if not metric.startswith("amount|") or metric.endswith("TOTAL"):
                        continue
                    label = metric.split("|", 1)[1]
                    quantity_col = fields.get("quantity|" + label)
                    matches = [
                        c for c in range(8, sheet.max_column + 1) if sheet.cell(3, c).value == label
                    ]
                    if quantity_col:
                        for col in matches[2:]:
                            sheet.cell(
                                r,
                                col,
                                f"=IFERROR({get_column_letter(amount_col)}{r}/"
                                f'{get_column_letter(quantity_col)}{r},"")',
                            )
                summary_row = summary_start + index + 1
                count = f'COUNTIFS({base},{metric_range},"amount|TOTAL")'
                complete = f'SUMIFS({valid_range},{base},{metric_range},"amount|TOTAL")'
                sheet.cell(
                    summary_row,
                    1,
                    f'=IF({start_cell}="","请选择有效年份和周数",'
                    f'TEXT({start_cell},"yyyy-mm-dd")&" 至 "&'
                    f'TEXT({start_cell}+6,"yyyy-mm-dd")&"：已有 "&{count}'
                    f'&"/7 天；已核验 "&{complete}&"/7 天")',
                )
                # Clear a misleading stale Week label on percentage-only rows, never its formula.
            for r in range(36, min(rows) + 8):
                value = sheet.cell(r, 2).value
                if r not in rows and isinstance(value, str) and value.startswith("Week "):
                    sheet.cell(
                        r,
                        2,
                        "月构成比"
                        if any(isinstance(c.value, str) and "$E$4" in c.value for c in sheet[r])
                        else "",
                    )
        if "数据源-邮件" in book:
            pending = any(
                days[day].get("catalog_pending")
                or any(i.get("pending") for i in days[day].get("issues", []))
                for day in semantic
            )
            book["数据源-邮件"]["B13"] = (
                "部分SKU/品类待确认，请核对后发送"
                if pending
                else "请按报告日期核对邮件字段；手填达成率保留"
            )
        book.save(path)
        return changed
    finally:
        book.close()

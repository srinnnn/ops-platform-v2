"""Visible unresolved allocations in the report; original report formulas stay intact."""

from __future__ import annotations

from datetime import date
from decimal import Decimal

from openpyxl.comments import Comment
from openpyxl.styles import Font, PatternFill
from openpyxl.workbook import Workbook

from ...core.issue_scope import is_out_of_scope_legacy_issue
from ...core.models import Issue
from .formula_repair import excel_value_to_date, find_date_row


def remove_out_of_scope_notices(workbook: Workbook, *, compact: bool = False) -> int:
    """Remove only the obsolete notices created by the earlier blank-column rule."""
    if "日报指标待补录" not in workbook:
        return 0
    sheet = workbook["日报指标待补录"]
    rows = []
    for row in range(2, sheet.max_row + 1):
        key, message = sheet.cell(row, 2).value, sheet.cell(row, 3).value
        if (
            key in {"退款与体验", "咨询与客服"}
            and isinstance(message, str)
            and message.startswith(f"{key}以下字段尚未接入或口径未确认，留空待处理：")
        ):
            if any(cell.data_type == "f" for cell in sheet[row]):
                raise ValueError("范围外提醒行含公式，不能自动清理")
            rows.append(row)
    if compact and rows:
        for tab in workbook:
            for cells in tab.iter_rows():
                for cell in cells:
                    if (
                        cell.data_type == "f"
                        and isinstance(cell.value, str)
                        and "日报指标待补录" in cell.value
                    ):
                        raise ValueError("待补录表被公式引用，不能移动其行")
        for row in reversed(rows):
            sheet.delete_rows(row)
        if (
            sheet.cell(1, 1).value is None
            and sheet.cell(2, 1).value == "报告日期"
            and sheet.cell(2, 2).value == "指标"
        ):
            sheet.delete_rows(1)
    else:
        for row in rows:
            for cell in sheet[row]:
                cell.value = None
    return len(rows)


def write_pending_issues(workbook: Workbook, report_date: date, issues: list[Issue]) -> None:
    remove_out_of_scope_notices(workbook)
    pending = [
        issue for issue in issues if issue.pending and issue.pending.get("kind") == "unmapped_sku"
    ]
    other = [
        issue
        for issue in issues
        if issue.pending
        and issue.pending.get("kind") not in {
            "unmapped_sku", "duplicate_sku", "template_display_error"
        }
        and not is_out_of_scope_legacy_issue(issue.model_dump(mode="json"))
    ]
    previous = []
    previous_reconciliation = []
    if "待处理异常" in workbook:
        for cells in workbook["待处理异常"].iter_rows(min_row=2):
            day = excel_value_to_date(cells[0].value)
            if day is not None and day < report_date and cells[5].value is not None:
                previous.append((day, str(cells[2].value or "（空）"), str(cells[5].value)))
                cells[7].value = "是，累计不完整，可继续"
    if "日报指标待补录" in workbook:
        for cells in workbook["日报指标待补录"].iter_rows(min_row=2):
            day = excel_value_to_date(cells[0].value)
            if (
                day is not None
                and day < report_date
                and len(cells) >= 5
                and cells[4].value == "source_reconciliation"
            ):
                previous_reconciliation.append(f"{day} {cells[1].value}")
    if other:
        name = "日报指标待补录"
        sheet = workbook[name] if name in workbook else workbook.create_sheet(name)
        if sheet.max_row == 1 and sheet.cell(1, 1).value is None:
            for header_column, header in enumerate(
                ["报告日期", "指标", "说明", "处理方式", "异常类型"], 1
            ):
                sheet.cell(1, header_column, header)
        elif sheet.cell(1, 5).value in (None, ""):
            sheet.cell(1, 5, "异常类型")
        for issue in other:
            item = issue.pending or {}
            sheet.append([report_date, item["key"], issue.message, item["action"], item["kind"]])
            sheet.cell(sheet.max_row, 1).number_format = "yyyy-mm-dd"
        daily = workbook["日報"]
        row = find_date_row(daily, report_date)
        reconciliation = [
            issue for issue in other if (issue.pending or {}).get("kind") == "source_reconciliation"
        ]
        if reconciliation:
            cell = daily.cell(row, 1)
            old = cell.comment.text if cell.comment else ""
            text = "\n".join(issue.message for issue in reconciliation)
            cell.comment = Comment(
                (old + "\n\n" if old else "") + text + "\n详见日报指标待补录。", "碧柔日报"
            )
            fan_issues = [
                issue.message
                for issue in reconciliation
                if issue.code == "FAN_PREVIOUS_BASIS_DIFFERENCE"
            ]
            if fan_issues:
                member = workbook["粉丝&会员"]
                member_row = find_date_row(member, report_date)
                member.cell(member_row, 7).comment = Comment("\n".join(fan_issues), "碧柔日报")
    if previous_reconciliation:
        daily = workbook["日報"]
        row = find_date_row(daily, report_date)
        cell = daily.cell(row, 1)
        old = cell.comment.text if cell.comment else ""
        summary = "、".join(previous_reconciliation[:8])
        if len(previous_reconciliation) > 8:
            summary += f"等共{len(previous_reconciliation)}项"
        cell.comment = Comment(
            (old + "\n\n" if old else "")
            + f"此前来源差异仍待核对：{summary}；相关累计可能不一致，详见日报指标待补录。",
            "碧柔日报",
        )
    if not pending and not previous:
        return
    name = "待处理异常"
    if name in workbook:
        sheet = workbook[name]
    else:
        sheet = workbook.create_sheet(name)
        sheet.append(
            [
                "报告日期",
                "异常",
                "商家编码",
                "商品",
                "原始数量",
                "待归属金额（元）",
                "影响范围",
                "影响下一期计算",
                "源文件",
                "源Sheet",
                "源行",
                "处理方式",
            ]
        )
        for cell in sheet[1]:
            cell.font = Font(bold=True, color="FFFFFF")
            cell.fill = PatternFill("solid", fgColor="18385A")
        sheet.freeze_panes = "A2"
        for column in "ABCDEFGHIJKL":
            sheet.column_dimensions[column].width = 24
        sheet.column_dimensions["D"].width = 55
        sheet.column_dimensions["G"].width = 70
        sheet.column_dimensions["L"].width = 70
        sheet.sheet_properties.tabColor = "D4A345"
    for issue in pending:
        item = issue.pending or {}
        sources = item.get("sources", [])
        values = [
            report_date,
            item["label"],
            item["key"],
            item.get("title", ""),
            float(Decimal(item["quantity"])),
            float(Decimal(item["amount"])),
            item["affected_outputs"],
            "是，下一期开始前处理" if item["required_before_next"] else "是，累计不完整，可继续",
            "; ".join(sorted({str(s["file"]) for s in sources})),
            "; ".join(sorted({str(s["sheet"]) for s in sources})),
            ", ".join(str(s["row"]) for s in sources),
            item["action"],
        ]
        sheet.append(values)
        sheet.cell(sheet.max_row, 1).number_format = "yyyy-mm-dd"
        sheet.cell(sheet.max_row, 3).number_format = "@"
        sheet.cell(sheet.max_row, 6).number_format = "0.00"
        for cell in sheet[sheet.max_row]:
            if isinstance(cell.value, str):
                cell.data_type = "s"
    sheet.auto_filter.ref = sheet.dimensions
    amount = sum((Decimal((issue.pending or {})["amount"]) for issue in pending), Decimal("0"))
    history = "、".join(f"{day} {code} {value}元" for day, code, value in previous[:8])
    if len(previous) > 8:
        history += f"等共{len(previous)}项"
    text = (
        f"{report_date} 本日有{len(pending)}项SKU归属待确认，待归属金额{amount}元；"
        + (f"此前尚未处理：{history}。" if history else "")
        + "品类及SKU销售明细与其周/月累计仅含已映射部分，不可作为完整销售分配。"
        "全店源金额及原始订单完整保留，确认后重算。详见“待处理异常”。"
    )

    def annotate(cell: object) -> None:
        previous = cell.comment.text if cell.comment else ""  # type: ignore[attr-defined]
        cell.comment = Comment((previous + "\n\n" if previous else "") + text, "碧柔日报")  # type: ignore[attr-defined]

    for title in ("日報", "防晒", "卸妆", "洁面"):
        row = find_date_row(workbook[title], report_date)
        annotate(workbook[title].cell(row, 1))
        if title != "日報":
            annotate(workbook[title].cell(row, 5))
    sku = workbook["SKU销售明细"]
    for cell in sku[1]:
        if excel_value_to_date(cell.value) == report_date:
            annotate(cell)
    if previous or pending:
        cell = sku["AM1"]
        old = cell.comment.text if cell.comment and cell.comment.author != "碧柔日报" else ""
        cell.comment = Comment((old + "\n\n" if old else "") + text, "碧柔日报")

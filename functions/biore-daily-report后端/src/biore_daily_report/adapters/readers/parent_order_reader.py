from __future__ import annotations

from datetime import date
from decimal import Decimal
from pathlib import Path

from openpyxl import load_workbook

from ...core.models import ParentOrderRecord, SourceRef
from .common import (
    as_datetime,
    as_decimal,
    as_identifier,
    header_index,
    require_headers,
)

REQUIRED_HEADERS = (
    "订单编号",
    "买家实付金额",
    "订单状态",
    "订单付款时间",
    "宝贝总数量",
    "购物金信息",
    "全域购物金信息",
)


def read_parent_orders(path: Path, report_date: date) -> list[ParentOrderRecord]:
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        worksheet = workbook.active
        if worksheet is None:
            raise ValueError(f"{path.name} 没有可读取的工作表")
        rows = worksheet.iter_rows(values_only=True)
        headers = next(rows)
        if len(headers) != 7:
            raise ValueError(f"{path.name} 应为 7 列，实际 {len(headers)} 列")
        index = header_index(headers)
        require_headers(index, REQUIRED_HEADERS, path)
        records: list[ParentOrderRecord] = []
        unexpected_dates: set[date] = set()
        for excel_row, values in enumerate(rows, start=2):
            if not any(value not in (None, "") for value in values):
                continue
            payment_time = as_datetime(values[index["订单付款时间"]], "订单付款时间", excel_row)
            if payment_time.date() != report_date:
                unexpected_dates.add(payment_time.date())
                continue
            order_id = as_identifier(values[index["订单编号"]], "订单编号", excel_row)
            records.append(
                ParentOrderRecord(
                    order_id=order_id,
                    buyer_paid_amount=as_decimal(
                        values[index["买家实付金额"]],
                        "买家实付金额",
                        excel_row,
                        default=Decimal("0"),
                    ),
                    order_status=str(values[index["订单状态"]] or "").strip(),
                    payment_time=payment_time,
                    item_quantity=as_decimal(values[index["宝贝总数量"]], "宝贝总数量", excel_row),
                    shopping_card_info=str(values[index["购物金信息"]] or "").strip(),
                    global_shopping_card_info=str(values[index["全域购物金信息"]] or "").strip(),
                    raw_fields=list(values),
                    source=SourceRef(
                        file=str(path.resolve()),
                        sheet=worksheet.title,
                        row=excel_row,
                        business_key=order_id,
                    ),
                )
            )
        if unexpected_dates:
            rendered = ", ".join(sorted(value.isoformat() for value in unexpected_dates))
            raise ValueError(
                f"{path.name} 含非报告日付款数据：{rendered}；期望仅含 {report_date.isoformat()}"
            )
        verified_empty = (
            "_i4_json_evidence" in workbook
            and list(next(workbook["_i4_json_evidence"].iter_rows(values_only=True)))
            == ["validated-json-v1", report_date.isoformat(), 0]
        )
        if not records and not verified_empty:
            raise ValueError(f"{path.name} 未找到报告日 {report_date.isoformat()} 的父订单")
        return records
    finally:
        workbook.close()

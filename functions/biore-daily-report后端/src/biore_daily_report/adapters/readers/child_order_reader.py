from __future__ import annotations

from datetime import date
from decimal import Decimal
from pathlib import Path

from openpyxl import load_workbook

from ...core.models import ChildOrderRecord, SourceRef
from .common import (
    as_datetime,
    as_decimal,
    as_identifier,
    header_index,
    require_headers,
)

REQUIRED_HEADERS = (
    "子订单编号",
    "主订单编号",
    "商品标题",
    "商品价格",
    "购买数量",
    "商家编码",
    "买家应付货款",
    "订单付款时间",
    "商品ID",
)


def read_child_orders(path: Path, report_date: date) -> list[ChildOrderRecord]:
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        worksheet = workbook.active
        if worksheet is None:
            raise ValueError(f"{path.name} 没有可读取的工作表")
        rows = worksheet.iter_rows(values_only=True)
        headers = next(rows)
        if len(headers) != 35:
            raise ValueError(f"{path.name} 应为 35 列，实际 {len(headers)} 列")
        index = header_index(headers)
        require_headers(index, REQUIRED_HEADERS, path)
        records: list[ChildOrderRecord] = []
        unexpected_dates: set[date] = set()
        for excel_row, values in enumerate(rows, start=2):
            if not any(value not in (None, "") for value in values):
                continue
            payment_time = as_datetime(values[index["订单付款时间"]], "订单付款时间", excel_row)
            if payment_time.date() != report_date:
                unexpected_dates.add(payment_time.date())
                continue
            child_order_id = as_identifier(values[index["子订单编号"]], "子订单编号", excel_row)
            records.append(
                ChildOrderRecord(
                    child_order_id=child_order_id,
                    parent_order_id=as_identifier(
                        values[index["主订单编号"]], "主订单编号", excel_row
                    ),
                    product_title=str(values[index["商品标题"]] or "").strip(),
                    product_price=as_decimal(
                        values[index["商品价格"]],
                        "商品价格",
                        excel_row,
                        default=Decimal("0"),
                    ),
                    quantity=as_decimal(values[index["购买数量"]], "购买数量", excel_row),
                    merchant_code=str(values[index["商家编码"]] or "").strip(),
                    buyer_payable_amount=as_decimal(
                        values[index["买家应付货款"]],
                        "买家应付货款",
                        excel_row,
                        default=Decimal("0"),
                    ),
                    payment_time=payment_time,
                    product_id=as_identifier(values[index["商品ID"]], "商品ID", excel_row),
                    raw_fields=list(values),
                    source=SourceRef(
                        file=str(path.resolve()),
                        sheet=worksheet.title,
                        row=excel_row,
                        business_key=child_order_id,
                    ),
                )
            )
        if unexpected_dates:
            rendered = ", ".join(sorted(value.isoformat() for value in unexpected_dates))
            raise ValueError(
                f"{path.name} 含非报告日付款数据：{rendered}；期望仅含 {report_date.isoformat()}"
            )
        if not records:
            raise ValueError(f"{path.name} 未找到报告日 {report_date.isoformat()} 的已付款子订单")
        return records
    finally:
        workbook.close()

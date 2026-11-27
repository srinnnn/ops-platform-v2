from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Literal, cast

import xlrd

from ...core.models import ProductRecord, SourceRef
from .common import (
    as_date,
    as_decimal,
    as_identifier,
    as_int,
    as_rate,
    header_index,
    require_headers,
)

REQUIRED_HEADERS = (
    "统计日期",
    "商品ID",
    "商品名称",
    "商品访客数",
    "商品浏览量",
    "商品详情页跳出率",
    "商品收藏人数",
    "商品加购件数",
    "支付件数",
    "支付金额",
    "商品支付转化率",
    "成功退款金额",
)


def _xls_date(value: object, datemode: int) -> object:
    if isinstance(value, float) and value > 20000:
        mode = cast(Literal[0, 1], datemode)
        return datetime(*xlrd.xldate_as_tuple(value, mode)).date()
    return value


def read_item_rank(path: Path, report_date: date) -> list[ProductRecord]:
    book = xlrd.open_workbook(str(path), on_demand=True)
    try:
        sheet = book.sheet_by_index(0)
        if sheet.ncols != 38:
            raise ValueError(f"{path.name} 应为 38 列，实际 {sheet.ncols} 列")
        headers = sheet.row_values(4)
        index = header_index(headers)
        require_headers(index, REQUIRED_HEADERS, path)
        records: list[ProductRecord] = []
        unexpected_dates: set[date] = set()
        for row_index in range(5, sheet.nrows):
            values = sheet.row_values(row_index)
            if not any(str(value).strip() for value in values):
                continue
            excel_row = row_index + 1
            row_date = as_date(
                _xls_date(values[index["统计日期"]], book.datemode), "统计日期", excel_row
            )
            if row_date != report_date:
                unexpected_dates.add(row_date)
                continue
            product_id = as_identifier(values[index["商品ID"]], "商品ID", excel_row)
            records.append(
                ProductRecord(
                    report_date=row_date,
                    product_id=product_id,
                    product_name=str(values[index["商品名称"]]).strip(),
                    visitors=as_int(values[index["商品访客数"]], "商品访客数", excel_row, 0),
                    page_views=as_int(values[index["商品浏览量"]], "商品浏览量", excel_row, 0),
                    bounce_rate=as_rate(
                        values[index["商品详情页跳出率"]], "商品详情页跳出率", excel_row
                    ),
                    favorites=as_int(values[index["商品收藏人数"]], "商品收藏人数", excel_row, 0),
                    add_to_cart=as_int(values[index["商品加购件数"]], "商品加购件数", excel_row, 0),
                    payment_items=as_int(values[index["支付件数"]], "支付件数", excel_row, 0),
                    payment_amount=as_decimal(
                        values[index["支付金额"]],
                        "支付金额",
                        excel_row,
                        default=Decimal("0"),
                    ),
                    payment_conversion_rate=as_rate(
                        values[index["商品支付转化率"]], "商品支付转化率", excel_row
                    ),
                    successful_refund_amount=as_decimal(
                        values[index["成功退款金额"]],
                        "成功退款金额",
                        excel_row,
                        default=Decimal("0"),
                    ),
                    raw_headers=[str(header).strip() for header in headers],
                    raw_fields=list(values),
                    source=SourceRef(
                        file=str(path.resolve()),
                        sheet=sheet.name,
                        row=excel_row,
                        business_key=product_id,
                    ),
                )
            )
        if unexpected_dates:
            rendered = ", ".join(sorted(value.isoformat() for value in unexpected_dates))
            raise ValueError(
                f"{path.name} 含非报告日数据：{rendered}；期望仅含 {report_date.isoformat()}"
            )
        if not records:
            raise ValueError(f"{path.name} 未找到报告日 {report_date.isoformat()} 的商品数据")
        return records
    finally:
        book.release_resources()

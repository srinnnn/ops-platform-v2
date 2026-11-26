from __future__ import annotations

import os
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

import yaml
from openpyxl import load_workbook

from ...application.task_dictionary import i1_headers
from ...core.models import CoreDailyRecord, SourceRef
from .common import as_date, as_decimal, as_int, as_rate, header_index, require_headers

REQUIRED_HEADERS = (
    "统计日期",
    "访客数",
    "浏览量",
    "支付金额",
    "支付买家数",
    "支付子订单数",
    "支付件数",
    "支付父订单数",
)


def _optional_int(
    values: tuple[Any, ...], index: dict[str, int], header: str, row_number: int
) -> int | None:
    if header not in index or values[index[header]] in (None, ""):
        return None
    return as_int(values[index[header]], header, row_number)


def _optional_decimal(
    values: tuple[Any, ...], index: dict[str, int], header: str, row_number: int
) -> Decimal | None:
    if header not in index or values[index[header]] in (None, ""):
        return None
    return as_decimal(values[index[header]], header, row_number)


def read_core_daily(path: Path, report_date: date) -> CoreDailyRecord:
    config_root = Path(os.environ.get(
        "BIORE_CONFIG_ROOT", str(Path(__file__).resolve().parents[4] / "config")
    ))
    contract = yaml.safe_load((config_root / "input_contracts.yaml").read_text(encoding="utf-8"))[
        "i1_core_daily"
    ]
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        worksheet = workbook["data"]
        rows = worksheet.iter_rows(values_only=True)
        headers = next(rows)
        index = header_index(i1_headers(headers, require_sources=True))
        require_headers(index, REQUIRED_HEADERS, path)
        optional = {
            "followers": "关注店铺人数",
            "member_total": "会员总数",
            "new_members": "新增会员数",
            "active_members": "活跃会员数",
            "member_gmv": "会员成交金额",
            "member_buyers": "会员成交人数",
        }
        for excel_row, values in enumerate(rows, start=2):
            if values[index["统计日期"]] in (None, ""):
                continue
            row_date = as_date(values[index["统计日期"]], "统计日期", excel_row)
            if row_date != report_date:
                continue

            raw_fields = {
                str(header): values[column]
                for header, column in index.items()
                if column < len(values)
            }
            normalized_fields: dict[str, Any] = {}
            for header, value in raw_fields.items():
                kind = contract["field_types"].get(header, contract["default_field_type"])
                if kind == "date":
                    normalized_fields[header] = as_date(value, header, excel_row)
                elif kind == "text":
                    normalized_fields[header] = value
                elif value is None or str(value).strip() in {"", "-", "--"}:
                    normalized_fields[header] = None
                elif kind == "rate":
                    normalized_fields[header] = as_rate(value, header, excel_row)
                elif kind == "decimal":
                    normalized_fields[header] = as_decimal(value, header, excel_row)
                else:
                    raise ValueError(f"I1字段类型未支持：{header}={kind}")

            return CoreDailyRecord(
                report_date=row_date,
                visitors=as_int(values[index["访客数"]], "访客数", excel_row),
                page_views=as_int(values[index["浏览量"]], "浏览量", excel_row),
                payment_amount=as_decimal(values[index["支付金额"]], "支付金额", excel_row),
                payment_buyers=as_int(values[index["支付买家数"]], "支付买家数", excel_row),
                payment_child_orders=as_int(
                    values[index["支付子订单数"]], "支付子订单数", excel_row
                ),
                payment_items=as_int(values[index["支付件数"]], "支付件数", excel_row),
                payment_parent_orders=as_int(
                    values[index["支付父订单数"]], "支付父订单数", excel_row
                ),
                followers=_optional_int(values, index, optional["followers"], excel_row),
                member_total=_optional_int(values, index, optional["member_total"], excel_row),
                new_members=_optional_int(values, index, optional["new_members"], excel_row),
                active_members=_optional_int(values, index, optional["active_members"], excel_row),
                member_gmv=_optional_decimal(values, index, optional["member_gmv"], excel_row),
                member_buyers=_optional_int(values, index, optional["member_buyers"], excel_row),
                raw_fields=raw_fields,
                normalized_fields=normalized_fields,
                source=SourceRef(
                    file=str(path.resolve()),
                    sheet="data",
                    row=excel_row,
                    business_key=report_date.isoformat(),
                ),
            )
    finally:
        workbook.close()
    raise ValueError(f"{path.name} 的 data 工作表未找到报告日 {report_date.isoformat()}")

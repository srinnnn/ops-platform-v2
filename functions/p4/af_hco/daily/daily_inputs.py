"""Read-only daily traffic inputs; no sales or refund calculations."""
from dataclasses import dataclass
from datetime import date, datetime, time
from decimal import Decimal, InvalidOperation
from pathlib import Path
import re

from .domain import ReviewError, store_for_brand
from .workbooks import Workbook


TRAFFIC_HEADERS = ('日期', 'PV', '加车次数', '小程序启动次数', 'UV', '加车人数')


@dataclass(frozen=True)
class DailyTrafficRow:
    report_date: date
    pv: int
    add_cart_count: int
    mini_program_launch_count: int
    uv: int
    add_cart_buyers: int


@dataclass(frozen=True)
class DailyTraffic:
    brand: str
    file_sha256: str
    sheet_name: str
    rows: tuple[DailyTrafficRow, ...]
    duplicate_rows: int
    brand_verification: str


def _traffic_date(value: object, row_number: int) -> date:
    if isinstance(value, datetime):
        if value.time() == time.min and value.tzinfo is None:
            return value.date()
    elif isinstance(value, date):
        return value
    elif isinstance(value, str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}', value.strip()):
        try:
            return date.fromisoformat(value.strip())
        except ValueError as exc:
            raise ReviewError(f'流量第{row_number}行日期无效') from exc
    raise ReviewError(f'流量第{row_number}行日期需要YYYY-MM-DD或无时间的Excel日期')


def _traffic_count(value: object, header: str, row_number: int) -> int:
    error = f'流量第{row_number}行{header}需要非负整数，不能缺失'
    if isinstance(value, bool) or not isinstance(value, (str, int, float, Decimal)):
        raise ReviewError(error)
    try:
        number = Decimal(value.strip()) if isinstance(value, str) else Decimal(str(value))
    except InvalidOperation as exc:
        raise ReviewError(error) from exc
    if not number.is_finite() or number < 0 or number.adjusted() > 18 or number != number.to_integral_value():
        raise ReviewError(error)
    return int(number)


def read_daily_traffic(source: Workbook, brand: str, sheet_name: str) -> DailyTraffic:
    store_for_brand(brand)
    filename_brands = set(re.findall(r'(?<![A-Z0-9])(ANF|AF|HCO)(?![A-Z0-9])', Path(source.name).stem.upper()))
    if any(("ANF" if name == "AF" else name) != brand for name in filename_brands):
        raise ReviewError('流量文件名品牌与所选品牌不一致或存在多个品牌')
    provenance = 'FILENAME_MATCH' if filename_brands else 'OPERATOR_SELECTED'
    with source.rows(sheet_name) as rows:
        header = tuple(v.strip() if isinstance(v, str) else '' for v in next(rows, ()))
        if any(header.count(name) != 1 for name in TRAFFIC_HEADERS):
            raise ReviewError('流量表头必须且只能包含一列：' + ' / '.join(TRAFFIC_HEADERS))
        columns = tuple(header.index(name) for name in TRAFFIC_HEADERS)
        accepted: dict[date, DailyTrafficRow] = {}
        duplicates = 0
        for row_number, row in enumerate(rows, start=2):
            if not any(value is not None and (not isinstance(value, str) or value.strip()) for value in row):
                continue
            values = tuple(row[index] if index < len(row) else None for index in columns)
            day = _traffic_date(values[0], row_number)
            counts = tuple(_traffic_count(value, name, row_number)
                           for value, name in zip(values[1:], TRAFFIC_HEADERS[1:]))
            record = DailyTrafficRow(day, *counts)
            if day in accepted:
                if accepted[day] != record:
                    raise ReviewError(f'流量重复日期{day.isoformat()}的数据冲突')
                duplicates += 1
            else:
                accepted[day] = record
        if not accepted:
            raise ReviewError('流量工作表没有有效日期数据')
        return DailyTraffic(brand, source.sha256, sheet_name,
                            tuple(accepted[day] for day in sorted(accepted)), duplicates, provenance)

"""Read-only daily traffic inputs; no sales or refund calculations."""
from dataclasses import dataclass
from datetime import date, datetime, time
from decimal import Decimal, InvalidOperation
from hashlib import file_digest
from pathlib import Path
import re

from .domain import ReviewError, store_for_brand
from .workbooks import open_read_only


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
    if not number.is_finite() or number < 0 or number != number.to_integral_value():
        raise ReviewError(error)
    return int(number)


def _traffic_file_identity(path: Path, brand: str, source_file_name: str | None) -> tuple[str, str]:
    store_for_brand(brand)
    if not isinstance(path, Path):
        raise ReviewError('流量需要有效文件路径')
    name = path.name if source_file_name is None else source_file_name
    if (not isinstance(name, str) or not name.strip() or name in {'.', '..'}
            or any(character in name for character in ('/', '\\', ':', '\x00'))):
        raise ReviewError('流量原文件名必须是不含路径的文件名')
    filename_brands = set(re.findall(r'(?<![A-Z0-9])(ANF|HCO)(?![A-Z0-9])', Path(name).stem.upper()))
    if filename_brands and filename_brands != {brand}:
        raise ReviewError('流量文件名品牌与所选品牌不一致或存在多个品牌')
    return name, 'FILENAME_MATCH' if filename_brands else 'OPERATOR_SELECTED'


def read_daily_traffic(path: Path, brand: str, sheet_name: str = '流量', *,
                       source_file_name: str | None = None) -> DailyTraffic:
    """Read all rows including hidden ones; require one unambiguous value per date.

    Explicit ANF/HCO filename tokens must match the selected brand. A neutral
    filename has OPERATOR_SELECTED provenance, not verified platform ownership.
    Filename dates never determine row dates or coverage.
    """
    _, provenance = _traffic_file_identity(path, brand, source_file_name)
    if not isinstance(sheet_name, str) or not sheet_name.strip():
        raise ReviewError('流量需要有效文件路径和工作表名称')
    try:
        with path.open('rb') as stream:
            digest = file_digest(stream, 'sha256').hexdigest()
    except OSError as exc:
        raise ReviewError('无法读取流量文件') from exc
    book = open_read_only(path)
    rows = None
    try:
        if sheet_name not in book.sheetnames:
            raise ReviewError('流量工作表不存在')
        sheet = book[sheet_name]
        rows = sheet.iter_rows(values_only=True)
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
        return DailyTraffic(brand, digest, sheet_name,
                            tuple(accepted[day] for day in sorted(accepted)), duplicates, provenance)
    finally:
        if rows is not None: rows.close()
        book.close()


def traffic_metadata(traffic: DailyTraffic) -> dict:
    """Serializable file inspection, separate from business report metrics."""
    return {
        'kind': 'TRAFFIC', 'brand': traffic.brand,
        'brand_verification': traffic.brand_verification,
        'file_sha256': traffic.file_sha256, 'sheet_name': traffic.sheet_name,
        'row_count': len(traffic.rows), 'duplicate_rows': traffic.duplicate_rows,
        'date_start': traffic.rows[0].report_date.isoformat(),
        'date_end': traffic.rows[-1].report_date.isoformat(),
        'dates': [row.report_date.isoformat() for row in traffic.rows],
        'headers': list(TRAFFIC_HEADERS),
    }


def inspect_daily_traffic_file(path: Path, brand: str, source_file_name: str | None = None) -> dict:
    """Enumerate workbook sheets, including explicit per-sheet parse failures.

    Uploaded UUID paths may supply the original basename for brand validation.
    This inspector never returns raw traffic rows; the API decides whether an
    all-invalid workbook may be retained for correction.
    """
    name, provenance = _traffic_file_identity(path, brand, source_file_name)
    book = open_read_only(path)
    try:
        sheets = tuple(book.sheetnames)
    finally:
        book.close()
    try:
        with path.open('rb') as stream:
            digest = file_digest(stream, 'sha256').hexdigest()
    except OSError as exc:
        raise ReviewError('无法读取流量文件') from exc
    results = []
    for sheet_name in sheets:
        try:
            traffic = read_daily_traffic(path, brand, sheet_name, source_file_name=name)
            results.append({'name': sheet_name, 'valid': True, 'metadata': traffic_metadata(traffic), 'error': None})
        except ReviewError as exc:
            results.append({'name': sheet_name, 'valid': False, 'metadata': None, 'error': str(exc)})
    return {'kind': 'TRAFFIC', 'brand': brand, 'file_name': name, 'file_sha256': digest,
            'brand_verification': provenance, 'sheets': results}

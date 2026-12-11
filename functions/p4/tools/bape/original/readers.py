from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
import math
from pathlib import Path
import json
import re

from .domain import BatchConfig, GenerationError, LaunchProduct, SkuRecord


def _unique_config_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise GenerationError(f'DUPLICATE_CONFIG_KEY: {key}')
        result[key] = value
    return result


def _banner_values(value: object) -> tuple[str, ...]:
    if not isinstance(value, list) or any(not isinstance(v, str) or not v.strip()
                                        or v != v.strip() or ',' in v or '\n' in v or '\r' in v
                                        or re.fullmatch(r'(SS|FW)\d{2}', v) for v in value):
        raise GenerationError('INVALID_BANNER_VALUES: use a list of nonempty extra tags without commas or seasons')
    if len(set(value)) != len(value):
        raise GenerationError('INVALID_BANNER_VALUES: duplicate tag')
    return tuple(value)


def load_batch_config(path: Path, launch_date: date) -> BatchConfig:
    """Read one dated, strictly validated batch of extra banner tags; [] overrides defaults."""
    try:
        raw = json.loads(path.read_text(encoding='utf-8-sig'), object_pairs_hook=_unique_config_keys)
    except (json.JSONDecodeError, UnicodeError) as exc:
        raise GenerationError('INVALID_BATCH_CONFIG: expected UTF-8 JSON') from exc
    if not isinstance(raw, dict) or set(raw) - {'launch_date', 'extra_banners', 'product_extra_banners'}:
        raise GenerationError('INVALID_BATCH_CONFIG: unknown fields or non-object')
    if not isinstance(raw.get('launch_date'), str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', raw['launch_date']):
        raise GenerationError('INVALID_BATCH_CONFIG: expected launch_date YYYY-MM-DD')
    try:
        day = date.fromisoformat(raw['launch_date'])
    except ValueError as exc:
        raise GenerationError('INVALID_BATCH_CONFIG: invalid date') from exc
    if day != launch_date:
        raise GenerationError('BATCH_DATE_MISMATCH')
    product_values = raw.get('product_extra_banners', {})
    if not isinstance(product_values, dict) or any(not re.fullmatch(r'[A-Z0-9]{13}', k) for k in product_values):
        raise GenerationError('INVALID_BATCH_CONFIG: product_extra_banners requires full PLU keys')
    return BatchConfig(day, _banner_values(raw.get('extra_banners', [])),
                       {code: _banner_values(tags) for code, tags in product_values.items()})


@dataclass(frozen=True)
class TemplateSheet:
    name: str
    headers: tuple[str, ...]
    original_last_row: int


def text(value: object) -> str:
    return '' if value is None else str(value).strip()


def retail(value: object) -> Decimal:
    if isinstance(value, bool) or value is None or value == '':
        raise GenerationError('INVALID_RETAIL: missing or boolean price')
    try:
        return Decimal(str(value))
    except InvalidOperation as exc:
        raise GenerationError('INVALID_RETAIL: nonnumeric price') from exc


def normalize_size(value: object) -> str:
    raw = text(value)
    if not raw:
        raise GenerationError('MISSING_SIZE')
    try:
        number = Decimal(raw)
    except InvalidOperation:
        return raw.lstrip('0') or '0'
    if not number.is_finite() or number <= 0 or number != number.to_integral_value():
        raise GenerationError('INVALID_SIZE: numeric sizes must be positive integers')
    return str(int(number))


def binary_rows(path: Path, sheet_name: str):
    try:
        from pyxlsb import open_workbook
    except ImportError as exc:
        raise GenerationError('MISSING_DEPENDENCY: install requirements.txt') from exc
    if path.suffix.lower() != '.xlsb':
        raise GenerationError('INVALID_INPUT_FORMAT: expected .xlsb')
    with open_workbook(str(path)) as book:
        if sheet_name not in book.sheets:
            raise GenerationError(f'MISSING_SHEET: {sheet_name}')
        with book.get_sheet(sheet_name) as sheet:
            for cells in sheet.rows(sparse=True):
                yield cells[0].r + 1, [c.v for c in cells]


@dataclass(frozen=True)
class SourceDisposition:
    row_number: int
    product_code: str
    raw_date: str
    disposition: str
    reason: str


@dataclass(frozen=True)
class LaunchAudit:
    products: list[LaunchProduct]
    records: list[SourceDisposition]


def parse_launch_date(value: object) -> date:
    """Only explicit year-first dates or finite Excel serial dates; never strip annotations."""
    from pyxlsb import convert_date
    if isinstance(value, datetime):
        return value.date()
    if type(value) is date:
        return value
    if isinstance(value, (float, int)) and not isinstance(value, bool):
        if not math.isfinite(value) or value <= 0 or value >= 2958466:
            raise GenerationError('UNRESOLVED_LAUNCH_DATE')
        try:
            return convert_date(value).date()
        except (OverflowError, ValueError) as exc:
            raise GenerationError('UNRESOLVED_LAUNCH_DATE') from exc
    raw = text(value)
    for pattern, fmt in ((r'\d{4}-\d{1,2}-\d{1,2}', '%Y-%m-%d'),
                         (r'\d{4}/\d{1,2}/\d{1,2}', '%Y/%m/%d'),
                         (r'\d{4}年\d{1,2}月\d{1,2}日', '%Y年%m月%d日')):
        if re.fullmatch(pattern, raw):
            try:
                return datetime.strptime(raw, fmt).date()
            except ValueError as exc:
                raise GenerationError('UNRESOLVED_LAUNCH_DATE') from exc
    raise GenerationError('UNRESOLVED_LAUNCH_DATE')


def audit_launch_plan(path: Path, launch_date: date,
                      decisions: dict[int, tuple[str, str]] | None = None) -> LaunchAudit:
    """Account for every post-header nonempty row; explicit exclude/date decisions keep reasons."""
    result = []
    records = []
    decisions = decisions or {}
    used_decisions = set()
    header_found = False
    for row_number, cells in binary_rows(path, 'Tmall+Wechat Launch Schedule'):
        if row_number == 2:
            expected = {1: 'PLU', 2: 'Description', 5: "8' Cat", 6: 'Gender', 10: 'CN Launch Date', 11: 'Original Retail'}
            if any(i >= len(cells) or text(cells[i]) != label for i, label in expected.items()):
                raise GenerationError('LAUNCH_SCHEMA_DRIFT')
            header_found = True
        if row_number < 3:
            continue
        if not any(text(c) for c in cells):
            continue  # Empty formatting rows are not source records.
        cells = list(cells) + [None] * max(0, 14 - len(cells))
        value, code = cells[10], text(cells[1])
        reason = ''
        if row_number in decisions:
            used_decisions.add(row_number)
            action, reason = decisions[row_number]
            if not isinstance(reason, str) or not reason.strip():
                raise GenerationError('MISSING_DECISION_REASON')
            if action == 'EXCLUDE':
                records.append(SourceDisposition(row_number, code, text(value), 'EXCLUDED', reason))
                continue
            value = action
        try:
            day = parse_launch_date(value)
        except GenerationError:
            records.append(SourceDisposition(row_number, code, text(cells[10]), 'NEEDS_REVIEW', 'UNRESOLVED_LAUNCH_DATE'))
            continue
        records.append(SourceDisposition(row_number, code, text(cells[10]),
                                         'SELECTED' if day == launch_date else 'OUT_OF_BATCH', reason or day.isoformat()))
        if day == launch_date:
            result.append(LaunchProduct(text(cells[1]), text(cells[2]), text(cells[5]), text(cells[6]),
                                        day, retail(cells[11]), text(cells[13])))
    if not header_found:
        raise GenerationError('LAUNCH_SCHEMA_DRIFT: header row missing')
    if set(decisions) != used_decisions:
        raise GenerationError('UNKNOWN_SOURCE_ROW_DECISION')
    return LaunchAudit(result, records)


def load_launch_plan(path: Path, launch_date: date) -> list[LaunchProduct]:
    """Legacy offline selection. Automation must consume the full audit, including unresolved rows."""
    return audit_launch_plan(path, launch_date).products


def load_sku_list(path: Path, product_codes: set[str]) -> list[SkuRecord]:
    result = []
    header_found = False
    for row_number, cells in binary_rows(path, '工作表1'):
        if row_number == 1:
            expected = {0: 'PLU', 1: 'SKU', 2: 'PLU+COL', 3: 'Cat', 9: 'Gender (SAP)',
                        10: "B' Cat", 12: 'Birth Season', 25: 'Original Retail (RMB)'}
            if any(i >= len(cells) or text(cells[i]) != label for i, label in expected.items()):
                raise GenerationError('SKU_SCHEMA_DRIFT')
            header_found = True
            continue
        code = text(cells[0])
        if code not in product_codes:
            continue
        sku_code, product_color = text(cells[1]), text(cells[2])
        if not product_color.startswith(code) or not sku_code.startswith(product_color):
            raise GenerationError(f'INVALID_SKU_PREFIX: row {row_number}')
        color = product_color[len(code):]
        # H/I are blank in the verified workbook; use its explicit PLU+COL relationship.
        size = normalize_size(sku_code[len(product_color):])
        result.append(SkuRecord(code, sku_code, color, size, text(cells[12]), text(cells[9]),
                                text(cells[3]), text(cells[10]), retail(cells[25])))
    if not header_found:
        raise GenerationError('SKU_SCHEMA_DRIFT: header row missing')
    return result


def read_template(path: Path) -> list[TemplateSheet]:
    from openpyxl import load_workbook
    result = []
    with path.open('rb') as stream:
        book = load_workbook(stream, read_only=True, data_only=True)
        try:
            if book.sheetnames != ['SPU信息', 'SKU信息']:
                raise GenerationError('TEMPLATE_SCHEMA_DRIFT: expected SPU信息 and SKU信息 only')
            for name in book.sheetnames:
                sheet = book[name]
                headers = tuple(text(cell.value) for cell in next(sheet.iter_rows(min_row=2, max_row=2)))
                if not all(headers) or len(set(headers)) != len(headers):
                    raise GenerationError(f'TEMPLATE_SCHEMA_DRIFT: {name} blank or duplicate headers')
                result.append(TemplateSheet(name, headers, sheet.max_row))
        finally:
            book.close()
    return result

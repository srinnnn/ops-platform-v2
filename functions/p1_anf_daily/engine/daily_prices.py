"""Price-label workbook structure only: no historical classification or order matching."""
from collections import Counter
from datetime import date, datetime
from hashlib import file_digest
from itertools import chain, islice
from pathlib import Path
import re

from openpyxl.utils import get_column_letter

from .domain import ReviewError
from .workbooks import map_headers, open_read_only

PRICE_HEADER_SCAN_ROWS = 20
PRICE_REQUIRED_FIELDS = ('brand', 'code', 'price_flag', 'effective_period')
PRICE_FIELD_HEADERS = {
    'brand': 'Brand', 'code': '商品编号', 'gender': '性别',
    'effective_period': '生效时间', 'time_note': '时间备注',
    'department': 'DEPT_NAME', 'key_item': 'KEY_ITM',
}


def _price_header_candidates(row: tuple) -> dict[str, list[int]]:
    names = [value.strip() if isinstance(value, str) else '' for value in row]
    candidates = {field: [i for i, name in enumerate(names) if name == label]
                  for field, label in PRICE_FIELD_HEADERS.items()}
    candidates['price_flag'] = [i for i, name in enumerate(names)
                                if re.match(r'^Price Flag(?:-|$)', name)]
    return candidates


def _metadata_value(value: object) -> str:
    if value is None:
        return ''
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    return str(value).strip()


def _inspect_price_sheet(sheet) -> dict:
    rows = sheet.iter_rows(values_only=True)
    preview = list(islice(rows, PRICE_HEADER_SCAN_ROWS))
    candidates = []
    for number, row in enumerate(preview, 1):
        fields = _price_header_candidates(row)
        score = sum(bool(fields[field]) for field in ('brand', 'code', 'price_flag'))
        if score >= 2:
            candidates.append((score, number, row, fields))
    best_score = max((item[0] for item in candidates), default=0)
    best = [item for item in candidates if item[0] == best_score]
    result = {'name': sheet.title, 'state': sheet.sheet_state, 'header_row': None,
              'headers': [], 'fields': {}, 'missing_fields': list(PRICE_REQUIRED_FIELDS),
              'ambiguous_fields': {}, 'duplicate_headers': [],
              'header_candidates': [item[1] for item in best], 'valid': False,
              'row_count': 0, 'flag_values': [], 'brand_values': [],
              'period_examples': [], 'missing_value_counts': {}}
    if len(best) != 1:
        return result
    _, number, header, field_candidates = best[0]
    fields = {field: positions[0] for field, positions in field_candidates.items() if len(positions) == 1}
    # Reuse the established exact Brand / 商品编号 / Price Flag contract where unambiguous.
    if all(len(field_candidates[key]) == 1 for key in ('brand', 'code', 'price_flag')):
        base = map_headers(header)
        fields.update(brand=base['brand'], code=base['code'], price_flag=base['flag'])
    names = [value.strip() if isinstance(value, str) else '' for value in header]
    duplicates = [{'label': name, 'indexes': [i for i, label in enumerate(names) if label == name]}
                  for name, count in Counter(names).items() if name and count > 1]
    ambiguous = {field: positions for field, positions in field_candidates.items() if len(positions) > 1}
    missing = [field for field in PRICE_REQUIRED_FIELDS if not field_candidates[field]]
    result.update(header_row=number, fields=fields, missing_fields=missing,
                  ambiguous_fields=ambiguous, duplicate_headers=duplicates,
                  valid=not missing and not ambiguous and not duplicates,
                  headers=[{'index': i, 'letter': get_column_letter(i + 1), 'label': name}
                           for i, name in enumerate(names) if name])
    counts = {'price_flag': Counter(), 'brand': Counter()}
    missing_values = Counter({field: 0 for field in fields})
    periods = []
    for row in chain(preview[number:], rows):
        if not any(value is not None and (not isinstance(value, str) or value.strip()) for value in row):
            continue
        result['row_count'] += 1
        for field, index in fields.items():
            value = _metadata_value(row[index] if index < len(row) else None)
            if not value:
                missing_values[field] += 1
            elif field in counts:
                counts[field][value] += 1
            elif field == 'effective_period' and value not in periods and len(periods) < 10:
                periods.append(value)
    result.update(flag_values=[{'value': key, 'count': count} for key, count in sorted(counts['price_flag'].items())],
                  brand_values=[{'value': key, 'count': count} for key, count in sorted(counts['brand'].items())],
                  period_examples=periods, missing_value_counts=dict(missing_values))
    return result


def inspect_daily_prices(path: Path) -> dict:
    """Return JSON-safe structural metadata; valid never means tags cover a report day.

    Indexes are zero-based physical columns, header_row is the one-based Excel row.
    Missing/ambiguous headers are reported per sheet, malformed workbooks raise ReviewError.
    Hidden sheets and rows remain included. Raw product codes are never returned or changed.
    """
    if not isinstance(path, Path):
        raise ReviewError('价格标签文件路径无效')
    book = open_read_only(path)
    try:
        with path.open('rb') as stream:
            digest = file_digest(stream, 'sha256').hexdigest()
        return {'kind': 'PRICE', 'file_sha256': digest, 'validation_scope': 'STRUCTURE_ONLY',
                'sheets': [_inspect_price_sheet(sheet) for sheet in book]}
    except OSError as exc:
        raise ReviewError('无法读取价格标签文件') from exc
    finally:
        book.close()

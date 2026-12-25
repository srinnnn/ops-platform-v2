"""Bounded, read-only XLSX parsing for both stores."""
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from io import BytesIO
from itertools import chain, islice
import re
from xml.etree.ElementTree import ParseError
from zipfile import BadZipFile, ZipFile
from zlib import error as CompressionError

from defusedxml.common import DefusedXmlException
from openpyxl import load_workbook
from openpyxl.utils import get_column_letter
from openpyxl.utils.exceptions import InvalidFileException

from .domain import BRAND_SHOPS, ReviewError, normalize_product_code

AF_HCO_SOURCE_FILE_BYTES = 20 * 1024**2
AF_HCO_SOURCE_EXPANDED_BYTES = 128 * 1024**2


class WorkbookTooLarge(ReviewError):
    pass


def _validate_brand(brand):
    if brand not in BRAND_SHOPS:
        raise ReviewError("请确认所选店铺。")


@contextmanager
def _open(data):
    if len(data) > AF_HCO_SOURCE_FILE_BYTES:
        raise WorkbookTooLarge("原表超过 20 MB，请拆分后上传。")
    source = BytesIO(data)
    try:
        with ZipFile(source) as archive:
            entries = archive.infolist()
            if len(entries) > 2000 or sum(item.file_size for item in entries) > AF_HCO_SOURCE_EXPANDED_BYTES:
                raise WorkbookTooLarge("工作簿解压后过大，请删除无关工作表后重新上传。")
            if len(set(archive.namelist())) != len(entries) or any(i.flag_bits & 1 for i in entries):
                raise ReviewError("工作簿有重复文件或已加密，请另存为普通 XLSX 文件。")
        book = load_workbook(source, read_only=True, data_only=True, keep_links=False)
        try:
            yield book
        finally:
            book.close()
    except ReviewError:
        raise
    except (BadZipFile, CompressionError, DefusedXmlException, ParseError, InvalidFileException,
            OSError, KeyError, ValueError, IndexError, TypeError, OverflowError, EOFError, NotImplementedError) as exc:
        raise ReviewError("无法读取工作簿，请另存为完整的 XLSX 文件后上传。") from exc
    finally:
        source.close()


@dataclass(frozen=True)
class ColumnFilter:
    column_index: int
    values: tuple[str, ...]

    def __post_init__(self):
        if (type(self.column_index) is not int or self.column_index < 0 or not self.values
                or len(set(self.values)) != len(self.values)
                or any(not isinstance(v, str) or not v.startswith(('s:', 'n:', 'd:', 'b:', 'null:'))
                       for v in self.values)):
            raise ReviewError('列筛选需要有效列和不重复的筛选值')


@dataclass(frozen=True)
class SheetFilter:
    sheet_name: str
    price_flags: tuple[str, ...] = ('RL',)
    columns: tuple[ColumnFilter, ...] = ()

    def __post_init__(self):
        if (not self.sheet_name or len(set(self.price_flags)) != len(self.price_flags)
                or any(not isinstance(v, str) or not v.strip() or v != v.strip() for v in self.price_flags)
                or len({c.column_index for c in self.columns}) != len(self.columns)):
            raise ReviewError('每张表的 Price Flag 和列筛选条件不能重复或包含无效值')


def filter_value_key(value: object) -> str:
    if value is None:
        return 'null:'
    if isinstance(value, str):
        return 's:' + value.strip()
    if isinstance(value, bool):
        return 'b:1' if value else 'b:0'
    if isinstance(value, (date, datetime)):
        return 'd:' + value.isoformat()
    if isinstance(value, (int, float, Decimal)):
        number = Decimal(str(value))
        if not number.is_finite():
            raise ReviewError('筛选值包含无效数字')
        text = format(number, 'f')
        if '.' in text:
            text = text.rstrip('0').rstrip('.')
        return 'n:' + ('0' if number == 0 else text)
    raise ReviewError('筛选列包含不支持的单元格类型')


def filter_value_label(key: str) -> str:
    labels = {'null:': '（空单元格）', 's:': '（空文本）', 'b:1': 'TRUE', 'b:0': 'FALSE'}
    if key in labels:
        return labels[key]
    suffix = {'n:': '（数字）', 'd:': '（日期/时间）'}.get(key[:2], '')
    return key[2:] + suffix


def validate_filter_columns(headers: tuple, fields: dict, config: SheetFilter, brand: str = 'ANF'):
    if config.price_flags and 'flag' not in fields:
        raise ReviewError(f'{config.sheet_name} 缺少 Price Flag 列，请取消该筛选或核对表头。')
    for rule in config.columns:
        if (rule.column_index >= len(headers) or not isinstance(headers[rule.column_index], str)
                or not headers[rule.column_index].strip()):
            raise ReviewError(f'{config.sheet_name} 筛选表头不存在或为空')
        if rule.column_index == fields.get('flag'):
            raise ReviewError('Price Flag请使用独立选项')
        if rule.column_index == fields.get('brand') and rule.values != ('s:' + brand,):
            raise ReviewError(f'Brand列只能选择当前店铺品牌 {brand}')


@dataclass(frozen=True)
class SheetProducts:
    sheet_name: str
    data_rows: int
    codes: tuple[str, ...]
    new_codes: tuple[str, ...] | None = None
    price_flags: tuple[str, ...] = ('RL',)
    applied_filters: tuple[dict, ...] = ()
    periods: tuple[str, ...] | None = None
    brand_rows: int = 0


def _header_candidates(headers: tuple) -> dict[str, list[int]]:
    names = [v.strip() if isinstance(v, str) else "" for v in headers]
    return {
        "brand": [i for i, v in enumerate(names) if v in ("Brand", "品牌")],
        "flag": [i for i, v in enumerate(names) if v == "价格标" or re.match(r"^Price Flag(?:-|$)", v)],
        "code": [i for i, v in enumerate(names) if v in ("商品编号", "商品编码", "KIC")],
        "period": [i for i, v in enumerate(names) if v in ("生效时间", "促销生效时间")],
    }


def map_headers(headers: tuple) -> dict[str, int]:
    mapping = {}
    labels = {'brand': 'Brand', 'code': '商品编号、商品编码或 KIC', 'flag': 'Price Flag',
              'period': '生效时间或促销生效时间'}
    for field, candidates in _header_candidates(headers).items():
        if not candidates and field in ('brand', 'flag', 'period'):
            continue
        if len(candidates) != 1:
            raise ReviewError(f"表头 {labels[field]} 必须且只能出现一次")
        mapping[field] = candidates[0]
    return mapping


def _validate_header_row(header_row: int | None):
    if header_row is not None and (type(header_row) is not int or not 1 <= header_row <= 1048576):
        raise ReviewError('表头行必须是 1 到 1048576 之间的整数')


def _sheet_rows(sheet, header_row: int | None):
    """Return the header and the same stream, positioned at the first data row."""
    if header_row is not None and sheet.max_row is not None and header_row > sheet.max_row:
        raise ReviewError(f'表头行 {header_row} 超出工作表范围')
    sheet.reset_dimensions()
    rows = sheet.iter_rows(min_row=header_row or 1, values_only=True)
    headers = next(rows, ())
    if header_row is None:
        # Retain the first-row diagnostic if there is no complete header.
        for number, row in enumerate(islice(chain((headers,), rows), 20), 1):
            columns = _header_candidates(row)
            # Never skip ambiguous required columns in favour of a later row.
            if columns['code'] or any(len(indices) > 1 for indices in columns.values()):
                header_row, headers = number, row
                break
    width = len(headers)
    padded = (row + (None,) * max(0, width - len(row)) for row in rows)
    return header_row or 1, headers, map_headers(headers), padded


def _in_brand(row, fields, brand):
    if 'brand' not in fields:
        return True
    value = row[fields['brand']]
    return isinstance(value, str) and value.strip() == brand


def inspect_workbook(data: bytes, *, brand: str | None = None, header_row: int | None = None) -> list[dict]:
    _validate_header_row(header_row)
    if brand is not None:
        _validate_brand(brand)
    with _open(data) as book:
        result = []
        for sheet in book.worksheets:
            last = sheet.max_row
            try:
                number, headers, fields, rows = _sheet_rows(sheet, header_row)
            except ReviewError as exc:
                result.append(dict(name=sheet.title, valid=False, fields={}, error=str(exc),
                                   headers=[], estimated_rows=None, price_flag_options=[]))
                continue
            counts = Counter()
            if brand and "flag" in fields:
                for row in rows:
                    flag = row[fields["flag"]]
                    if _in_brand(row, fields, brand) and isinstance(flag, str) and flag.strip():
                        counts[flag.strip()] += 1
            result.append(dict(
                name=sheet.title, valid=True, fields=fields, has_price_flag="flag" in fields,
                header_row=number, error=None, estimated_rows=max((last or number) - number, 0),
                headers=[dict(index=i, label=v.strip(), letter=get_column_letter(i+1))
                         for i, v in enumerate(headers) if isinstance(v, str) and v.strip()],
                price_flag_options=[dict(value=k, count=v) for k, v in sorted(counts.items())],
            ))
        return result


def read_filter_values(data: bytes, sheet_name: str, column_index: int, brand: str,
                       config: SheetFilter | None = None, *, header_row: int | None = None) -> dict:
    _validate_header_row(header_row)
    _validate_brand(brand)
    with _open(data) as book:
        if sheet_name not in book.sheetnames:
            raise ReviewError('工作表不存在')
        _, headers, fields, rows = _sheet_rows(book[sheet_name], header_row)
        if not 0 <= column_index < len(headers) or not isinstance(headers[column_index], str) or not headers[column_index].strip():
            raise ReviewError('筛选表头不存在')
        if config:
            if config.sheet_name != sheet_name or any(c.column_index == column_index for c in config.columns):
                raise ReviewError('递进条件须来自当前工作表的前置列，不能重复目标列')
            validate_filter_columns(headers, fields, config, brand)
        accepted = [(c.column_index, set(c.values)) for c in config.columns] if config else []
        counts = Counter()
        for row in rows:
            if not _in_brand(row, fields, brand) or not any(v is not None for v in row):
                continue
            if config and config.price_flags:
                flag = row[fields['flag']]
                if not isinstance(flag, str) or flag.strip() not in config.price_flags:
                    continue
            if not all(filter_value_key(row[index]) in values for index, values in accepted):
                continue
            if column_index == fields.get('flag') and not isinstance(row[column_index], str):
                continue
            counts[filter_value_key(row[column_index])] += 1
        return dict(sheet_name=sheet_name, column_index=column_index, header=headers[column_index].strip(),
                    values=[dict(key=k, label=filter_value_label(k), count=counts[k])
                            for k in sorted(counts, key=lambda k: (filter_value_label(k), k))])


def read_selected_sheets(data: bytes, sheets: list[str], brand: str = "ANF", stage_sheets: list[str] | None = None,
                         sheet_filters: tuple[SheetFilter, ...] = (), *,
                         header_row: int | None = None) -> list[SheetProducts]:
    _validate_header_row(header_row)
    _validate_brand(brand)
    if not sheets or len(set(sheets)) != len(sheets):
        raise ReviewError("请选择不重复的工作表")
    if stage_sheets and not set(stage_sheets) <= set(sheets):
        raise ReviewError('阶段工作表必须包含在读取列表中')
    configs = {s.sheet_name: s for s in sheet_filters}
    if len(configs) != len(sheet_filters) or not set(configs) <= set(sheets):
        raise ReviewError('筛选条件必须对应所选工作表且不能重复')
    with _open(data) as book:
        output = []
        for name in sheets:
            if name not in book.sheetnames:
                raise ReviewError(f"工作表不存在：{name}")
            output.append(_products(book[name], brand, header_row, configs.get(name),
                                    bool(stage_sheets and name in stage_sheets)))
        return output


def _products(sheet, brand, header_row, config, stage_mode):
    name = sheet.title
    header_number, headers, fields, rows = _sheet_rows(sheet, header_row)
    if config is None:
        default_rl = 'flag' in fields and headers[fields['flag']].strip() != '价格标'
        config = SheetFilter(name, ('RL',) if default_rl else ())
    validate_filter_columns(headers, fields, config, brand)
    accepted = [(rule.column_index, set(rule.values)) for rule in config.columns]
    markers = [i for i, v in enumerate(headers) if isinstance(v, str) and v.strip() == 'sale专区']
    if stage_mode and len(markers) != 1:
        raise ReviewError(f'{name} 累计核对需要唯一的 sale专区 表头（新增标记）')
    codes, new_codes, count = [], [], 0
    periods = [] if 'period' in fields else None
    step_counts = [0] * (2 + len(accepted))
    for number, row in enumerate(rows, header_number + 1):
        if not any(v is not None for v in row):
            continue
        count += 1
        row_brand = row[fields['brand']] if 'brand' in fields else brand
        if not isinstance(row_brand, str) or not row_brand.strip():
            raise ReviewError(f"{name} 第 {number} 行 Brand 缺失或无效")
        if row_brand.strip() != brand:
            continue
        step_counts[0] += 1
        if config.price_flags:
            flag = row[fields['flag']]
            if not isinstance(flag, str) or not flag.strip():
                raise ReviewError(f"{name} 第 {number} 行 Price Flag 缺失或无效")
            if flag.strip() not in config.price_flags:
                continue
        step_counts[1] += 1
        for step, (index, values) in enumerate(accepted, 2):
            if filter_value_key(row[index]) not in values:
                break
            step_counts[step] += 1
        else:
            try:
                code = normalize_product_code(row[fields['code']])
            except ReviewError as exc:
                raise ReviewError(f"{name} 第 {number} 行：{exc}") from exc
            codes.append(code)
            if periods is not None:
                period = row[fields['period']]
                periods.append('' if period is None else str(period).strip())
            if stage_mode:
                marker = row[markers[0]]
                if marker is not None and (not isinstance(marker, str) or marker.strip() not in ('', 'Y-新增')):
                    raise ReviewError(f"{name} 第 {number} 行 sale专区 仅接受空白或 Y-新增，请确认标记。")
                if marker and marker.strip() == 'Y-新增':
                    new_codes.append(code)
    if not codes:
        steps = [f'Brand={brand}：{step_counts[0]}行']
        if config.price_flags:
            steps.append(f'Price Flag={",".join(config.price_flags)}：{step_counts[1]}行')
        for i, rule in enumerate(config.columns, 2):
            labels = '/'.join(filter_value_label(v) for v in rule.values[:3])
            if len(rule.values) > 3:
                labels += '等'
            column = get_column_letter(rule.column_index + 1)
            steps.append(f'{column}·{headers[rule.column_index].strip()}={labels}：{step_counts[i]}行')
        raise ReviewError(f'{name} 没有满足全部条件的有效商品，请核对筛选条件。' + ' → '.join(steps))
    descriptions = tuple(
        dict(column_index=rule.column_index, header=headers[rule.column_index].strip(),
             values=[dict(key=v, label=filter_value_label(v)) for v in rule.values])
        for rule in config.columns
    )
    return SheetProducts(name, count, tuple(codes), tuple(new_codes) if stage_mode else None,
                         config.price_flags, descriptions,
                         periods=tuple(periods) if periods is not None else None,
                         brand_rows=step_counts[0])

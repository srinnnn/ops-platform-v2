from dataclasses import dataclass
from collections import Counter
from datetime import date, datetime
from decimal import Decimal
from itertools import chain, islice
from pathlib import Path
import re
from zipfile import BadZipFile
from xml.etree.ElementTree import ParseError

from openpyxl.reader.excel import ExcelReader
from openpyxl.reader.strings import Text, iterparse
from openpyxl.xml.constants import SHARED_STRINGS, SHEET_MAIN_NS
from openpyxl.utils import get_column_letter
from openpyxl.utils.exceptions import InvalidFileException

from .domain import ReviewError, normalize_product_code, store_for_brand


@dataclass(frozen=True)
class ColumnFilter:
    column_index: int
    values: tuple[str, ...]

    def __post_init__(self):
        if (type(self.column_index) is not int or self.column_index < 0 or not self.values
                or len(set(self.values)) != len(self.values)
                or any(not isinstance(v,str) or not v.startswith(('s:','n:','d:','b:','null:')) for v in self.values)):
            raise ReviewError('列筛选需要有效列和不重复的筛选值')


@dataclass(frozen=True)
class SheetFilter:
    sheet_name: str
    price_flags: tuple[str, ...] = ('RL',)
    columns: tuple[ColumnFilter, ...] = ()

    def __post_init__(self):
        if (not self.sheet_name or len(set(self.price_flags))!=len(self.price_flags)
                or any(not isinstance(v,str) or not v.strip() or v!=v.strip() for v in self.price_flags)
                or len({c.column_index for c in self.columns})!=len(self.columns)):
            raise ReviewError('每张表的 Price Flag 和列筛选条件不能重复或包含无效值')


def filter_value_key(value: object) -> str:
    if value is None:return 'null:'
    if isinstance(value,str):return 's:'+value.strip()
    if isinstance(value,bool):return 'b:'+('1' if value else '0')
    if isinstance(value,(date,datetime)):return 'd:'+value.isoformat()
    if isinstance(value,(int,float,Decimal)):
        number=Decimal(str(value))
        if not number.is_finite():raise ReviewError('筛选值包含无效数字')
        text=format(number,'f')
        if '.' in text:text=text.rstrip('0').rstrip('.')
        return 'n:'+('0' if number==0 else text)
    raise ReviewError('筛选列包含不支持的单元格类型')


def filter_value_label(key: str) -> str:
    if key=='null:':return '（空单元格）'
    if key=='s:':return '（空文本）'
    if key.startswith('b:'):return 'TRUE' if key=='b:1' else 'FALSE'
    if key.startswith('n:'):return key[2:]+'（数字）'
    if key.startswith('d:'):return key[2:]+'（日期/时间）'
    return key.partition(':')[2]


def validate_filter_columns(headers: tuple, fields: dict, config: SheetFilter, brand: str = 'ANF'):
    if config.price_flags and 'flag' not in fields:
        raise ReviewError(f'{config.sheet_name} 缺少 Price Flag 列，请取消该筛选或核对表头。')
    for rule in config.columns:
        if (rule.column_index>=len(headers) or not isinstance(headers[rule.column_index],str)
                or not headers[rule.column_index].strip()):
            raise ReviewError(f'{config.sheet_name} 筛选表头不存在或为空')
        if rule.column_index == fields.get('flag'):
            raise ReviewError('Price Flag请使用独立选项')
        if rule.column_index == fields['brand'] and rule.values != ('s:'+brand,):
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
        "brand": [i for i, v in enumerate(names) if v == "Brand"],
        "flag": [i for i, v in enumerate(names) if re.match(r"^Price Flag(?:-|$)", v)],
        "code": [i for i, v in enumerate(names) if v in ("商品编号", "商品编码", "KIC")],
        "period": [i for i, v in enumerate(names) if v in ("生效时间", "促销生效时间")],
    }


def map_headers(headers: tuple) -> dict[str, int]:
    mapping = {}
    labels = {'brand': 'Brand', 'code': '商品编号、商品编码或 KIC', 'flag': 'Price Flag',
              'period': '生效时间或促销生效时间'}
    for field, candidates in _header_candidates(headers).items():
        if not candidates and field in ('flag', 'period'):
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
    rows = sheet.iter_rows(min_row=header_row or 1, values_only=True)
    headers = next(rows, ())
    if header_row is None:
        # Retain the first-row diagnostic if there is no complete header.
        for number, row in enumerate(islice(chain((headers,), rows), 20), 1):
            columns = _header_candidates(row)
            # Never skip ambiguous required columns in favour of a later row.
            if (columns['brand'] and columns['code']) or any(len(indices) > 1 for indices in columns.values()):
                header_row, headers = number, row
                break
    return header_row or 1, headers, map_headers(headers), rows


class _ReviewReader(ExcelReader):
    def read_strings(self):
        # ExcelReader otherwise builds a rich-text object for every shared
        # string, even for plain product codes outside the selected sheets.
        part = self.package.find(SHARED_STRINGS)
        if part is None:
            return
        item, plain = (f'{{{SHEET_MAIN_NS}}}{tag}' for tag in ('si', 't'))
        with self.archive.open(part.PartName[1:]) as source:
            for _, node in iterparse(source):
                if node.tag != item:
                    continue
                if not node.attrib and len(node) == 1 and node[0].tag == plain and not len(node[0]):
                    value = node[0].text or ''
                else:
                    value = Text.from_tree(node).content
                self.shared_strings.append(value.replace('x005F_', ''))
                node.clear()


def open_read_only(path: Path):
    try:
        reader = _ReviewReader(path, read_only=True, data_only=True, keep_links=False)
        try:
            reader.read()
        except Exception:
            reader.archive.close()
            raise
        return reader.wb
    except (BadZipFile, InvalidFileException, ParseError, OSError, KeyError, ValueError) as exc:
        raise ReviewError("无法读取 XLSX 工作簿，请确认文件格式及完整性") from exc


def _price_flag_options(sheet, fields, brand, header_row):
    """Count only the two text columns needed before the user can select sheets."""
    from xml.parsers import expat
    from xml.etree.ElementTree import TreeBuilder
    from openpyxl.worksheet._reader import WorkSheetParser

    # Keep openpyxl's cell semantics (shared strings, rich text, cached formulas).
    # A normal iter_rows(max_col=...) still decodes every cell of every row.
    ns = SHEET_MAIN_NS + '}'
    row_tag, cell_tag = ns + 'row', ns + 'c'
    columns = {get_column_letter(fields[key]+1): key for key in ('brand', 'flag')}
    counts = Counter()
    parser = expat.ParserCreate(namespace_separator='}')
    row = {}
    row_number = 0
    in_row = False
    last_row = sheet.max_row
    current = None
    builder = None

    def reject_doctype(*_):
        raise ReviewError('无法读取包含文档类型声明的工作表')

    def start(tag, attrs):
        nonlocal current, builder, row_number, in_row
        if builder is not None:
            builder.start('{'+tag if '}' in tag else tag, attrs)
        elif tag == row_tag:
            # Non-canonical rows need the full reader's dimension and gap handling.
            if in_row or not attrs.get('r', '').isdecimal() or int(attrs['r']) <= row_number:
                raise _FullRowRequired
            row_number = int(attrs['r'])
            if last_row and row_number > last_row:
                raise _FullRowRequired
            in_row = True
            row.clear()
        elif tag == cell_tag and in_row and row_number > header_row:
            if 'r' not in attrs:
                raise _FullRowRequired
            current = columns.get(attrs['r'].rstrip('0123456789').upper())
            if current:
                builder = TreeBuilder()
                builder.start('{'+tag, attrs)
                parser.CharacterDataHandler = builder.data

    def end(tag):
        nonlocal builder, in_row
        if builder is not None:
            element = builder.end('{'+tag if '}' in tag else tag)
            if tag == cell_tag:
                parser.CharacterDataHandler = None
                builder = None
                row[current] = reader.parse_cell(element)['value']
        elif tag == row_tag:
            in_row = False
            owner, flag = row.get('brand'), row.get('flag')
            if isinstance(owner, str) and owner.strip() == brand and isinstance(flag, str) and flag.strip():
                counts[flag.strip()] += 1

    parser.StartDoctypeDeclHandler = reject_doctype
    parser.StartElementHandler = start
    parser.EndElementHandler = end
    book = sheet.parent
    with sheet._get_source() as stream:
        reader = WorkSheetParser(stream, sheet._shared_strings, data_only=True, epoch=book.epoch,
                                 date_formats=book._date_formats, timedelta_formats=book._timedelta_formats)
        try:
            parser.ParseFile(stream)
        except _FullRowRequired:
            flags = _workbook_filter_values(book, sheet.title, fields['flag'], brand, header_row=header_row)
            return [dict(value=item['key'][2:], count=item['count']) for item in flags['values']
                    if item['key'].startswith('s:') and item['key'][2:]]
        except ReviewError:
            raise
        except (expat.ExpatError, IndexError, ValueError, KeyError) as exc:
            raise ReviewError('无法读取 XLSX 工作表，请确认文件格式及完整性') from exc
    return [dict(value=value, count=counts[value]) for value in sorted(counts)]


class _FullRowRequired(Exception):
    """Use the original reader for implicit coordinates or inconsistent dimensions."""


def inspect_workbook(path: Path, *, brand: str | None = None, header_row: int | None = None) -> list[dict]:
    _validate_header_row(header_row)
    if brand is not None:
        store_for_brand(brand)
    book = open_read_only(path)
    try:
        result = []
        for sheet in book:
            try:
                number, headers, fields, _ = _sheet_rows(sheet, header_row)
                result.append({"name": sheet.title, "valid": True, "fields": fields, "has_price_flag": 'flag' in fields,
                               "header_row": number,
                               "headers":[{'index':i,'label':v.strip(),'letter':get_column_letter(i+1)}
                                          for i,v in enumerate(headers) if isinstance(v,str) and v.strip()],
                               "error": None, "estimated_rows": max((sheet.max_row or number)-number, 0)})
            except ReviewError as exc:
                result.append({"name": sheet.title, "valid": False, "fields": {}, "error": str(exc)})
        if brand is not None:
            for sheet in result:
                sheet.setdefault('headers', [])
                sheet.setdefault('estimated_rows', None)
                sheet['price_flag_options'] = []
                if sheet.get('has_price_flag'):
                    sheet['price_flag_options'] = _price_flag_options(
                        book[sheet['name']], sheet['fields'], brand, sheet['header_row'])
        return result
    finally:
        book.close()


def read_filter_values(path: Path, sheet_name: str, column_index: int, brand: str,
                       config: SheetFilter | None = None, *, header_row: int | None = None) -> dict:
    _validate_header_row(header_row)
    store_for_brand(brand)
    book=open_read_only(path)
    try:
        return _workbook_filter_values(book, sheet_name, column_index, brand, config, header_row=header_row)
    finally:
        book.close()


def _workbook_filter_values(book, sheet_name: str, column_index: int, brand: str,
                            config: SheetFilter | None = None, *, header_row: int | None = None) -> dict:
    if sheet_name not in book.sheetnames:raise ReviewError('工作表不存在')
    _, headers, fields, rows = _sheet_rows(book[sheet_name], header_row)
    if not 0<=column_index<len(headers) or not isinstance(headers[column_index],str) or not headers[column_index].strip():
        raise ReviewError('筛选表头不存在')
    if config:
        if config.sheet_name!=sheet_name or any(c.column_index==column_index for c in config.columns):
            raise ReviewError('递进条件须来自当前工作表的前置列，不能重复目标列')
        validate_filter_columns(headers,fields,config,brand)
    accepted=[(c.column_index,set(c.values)) for c in config.columns] if config else []
    counts=Counter()
    for row in rows:
        value=row[fields['brand']]
        if not isinstance(value,str) or value.strip()!=brand:continue
        if config and config.price_flags:
            flag=row[fields['flag']]
            if not isinstance(flag,str) or flag.strip() not in config.price_flags:continue
        if not all(filter_value_key(row[index]) in values for index,values in accepted):continue
        if column_index == fields.get('flag') and not isinstance(row[column_index], str):continue
        counts[filter_value_key(row[column_index])]+=1
    return {'sheet_name':sheet_name,'column_index':column_index,'header':headers[column_index].strip(),
            'values':[{'key':key,'label':filter_value_label(key),'count':count}
                      for key,count in sorted(counts.items(),key=lambda item:(filter_value_label(item[0]),item[0]))]}


def read_selected_sheets(path: Path, sheets: list[str], brand: str = "ANF", stage_sheets: list[str] | None = None,
                         sheet_filters: tuple[SheetFilter, ...] = (), *,
                         header_row: int | None = None) -> list[SheetProducts]:
    _validate_header_row(header_row)
    store_for_brand(brand)
    if not sheets or len(set(sheets)) != len(sheets):
        raise ReviewError("请选择不重复的工作表")
    if stage_sheets and not set(stage_sheets) <= set(sheets):
        raise ReviewError('阶段工作表必须包含在读取列表中')
    configs={s.sheet_name:s for s in sheet_filters}
    if len(configs)!=len(sheet_filters) or not set(configs)<=set(sheets):
        raise ReviewError('筛选条件必须对应所选工作表且不能重复')
    book = open_read_only(path)
    try:
        output = []
        for name in sheets:
            if name not in book.sheetnames:
                raise ReviewError(f"工作表不存在：{name}")
            header_number, headers, fields, rows = _sheet_rows(book[name], header_row)
            config = configs.get(name) or SheetFilter(name, ('RL',) if 'flag' in fields else ())
            validate_filter_columns(headers,fields,config,brand)
            accepted=[(rule.column_index,set(rule.values)) for rule in config.columns]
            stage_mode = bool(stage_sheets and name in stage_sheets)
            marker_columns = [i for i,v in enumerate(headers) if isinstance(v,str) and v.strip()=='sale专区']
            if stage_mode and len(marker_columns) != 1:
                raise ReviewError(f'{name} 累计核对需要唯一的 sale专区 表头（新增标记）')
            codes, new_codes, count = [], [], 0
            periods = [] if 'period' in fields else None
            step_counts=[0]*(2+len(accepted))
            for number, row in enumerate(rows, header_number + 1):
                if not any(v is not None for v in row):
                    continue
                count += 1
                row_brand = row[fields["brand"]]
                if not isinstance(row_brand, str) or not row_brand.strip():
                    raise ReviewError(f"{name} 第 {number} 行 Brand 缺失或无效")
                if row_brand.strip()!=brand:continue
                step_counts[0]+=1
                if config.price_flags:
                    flag = row[fields["flag"]]
                    if not isinstance(flag, str) or not flag.strip():
                        raise ReviewError(f"{name} 第 {number} 行 Price Flag 缺失或无效")
                    if flag.strip() not in config.price_flags:continue
                step_counts[1]+=1
                matched=True
                for step,(index,values) in enumerate(accepted,2):
                    if filter_value_key(row[index]) not in values:
                        matched=False;break
                    step_counts[step]+=1
                if matched:
                    try:
                        code = normalize_product_code(row[fields["code"]])
                        codes.append(code)
                        if periods is not None:
                            period = row[fields['period']]
                            periods.append('' if period is None else str(period).strip())
                        if stage_mode:
                            marker = row[marker_columns[0]]
                            if marker is not None and (not isinstance(marker,str) or marker.strip() not in ('','Y-新增')):
                                raise ReviewError('sale专区 仅接受空白或 Y-新增，未知标记需确认')
                            if isinstance(marker,str) and marker.strip()=='Y-新增':
                                new_codes.append(code)
                    except ReviewError as exc:
                        raise ReviewError(f"{name} 第 {number} 行：{exc}") from exc
            if not codes:
                steps=[f'Brand={brand}：{step_counts[0]}行']
                if config.price_flags:
                    steps.append(f'Price Flag={",".join(config.price_flags)}：{step_counts[1]}行')
                for i,rule in enumerate(config.columns,2):
                    labels='/'.join(filter_value_label(v) for v in rule.values[:3])+('等' if len(rule.values)>3 else '')
                    steps.append(f'{get_column_letter(rule.column_index+1)}·{headers[rule.column_index].strip()}={labels}：{step_counts[i]}行')
                raise ReviewError(f'{name} 没有满足全部条件的有效商品；递进筛选：'+ ' → '.join(steps))
            descriptions=tuple({'column_index':rule.column_index,'header':headers[rule.column_index].strip(),
                                'values':[{'key':key,'label':filter_value_label(key)} for key in rule.values]}
                               for rule in config.columns)
            output.append(SheetProducts(name, count, tuple(codes), tuple(new_codes) if stage_mode else None,
                                        config.price_flags, descriptions,
                                        periods=tuple(periods) if periods is not None else None,
                                        brand_rows=step_counts[0]))
        return output
    finally:
        book.close()

from dataclasses import dataclass
from collections import Counter
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
import re
from zipfile import BadZipFile
from xml.etree.ElementTree import ParseError

from openpyxl import load_workbook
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
        if (not self.sheet_name or not self.price_flags or len(set(self.price_flags))!=len(self.price_flags)
                or any(not isinstance(v,str) or not v.strip() or v!=v.strip() for v in self.price_flags)
                or len({c.column_index for c in self.columns})!=len(self.columns)):
            raise ReviewError('每张表需要不重复的Price Flag及列筛选条件')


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
    for rule in config.columns:
        if (rule.column_index>=len(headers) or not isinstance(headers[rule.column_index],str)
                or not headers[rule.column_index].strip()):
            raise ReviewError(f'{config.sheet_name} 筛选表头不存在或为空')
        if rule.column_index == fields['flag']:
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


def map_headers(headers: tuple) -> dict[str, int]:
    names = [v.strip() if isinstance(v, str) else "" for v in headers]
    mapping = {}
    for field, candidates in {
        "brand": [i for i, v in enumerate(names) if v == "Brand"],
        "flag": [i for i, v in enumerate(names) if re.match(r"^Price Flag(?:-|$)", v)],
        "code": [i for i, v in enumerate(names) if v == "商品编号"],
    }.items():
        if len(candidates) != 1:
            raise ReviewError(f"表头 {field} 必须且只能出现一次（Brand / Price Flag / 商品编号）")
        mapping[field] = candidates[0]
    return mapping


def open_read_only(path: Path):
    try:
        return load_workbook(path, read_only=True, data_only=True, keep_links=False)
    except (BadZipFile, InvalidFileException, ParseError, OSError, KeyError, ValueError) as exc:
        raise ReviewError("无法读取 XLSX 工作簿，请确认文件格式及完整性") from exc


def inspect_workbook(path: Path, *, brand: str | None = None) -> list[dict]:
    book = open_read_only(path)
    try:
        result = []
        for sheet in book:
            headers = next(sheet.iter_rows(min_row=1, max_row=1, values_only=True), ())
            try:
                fields = map_headers(headers)
                result.append({"name": sheet.title, "valid": True, "fields": fields,
                               "headers":[{'index':i,'label':v.strip(),'letter':get_column_letter(i+1)}
                                          for i,v in enumerate(headers) if isinstance(v,str) and v.strip()],
                               "error": None, "estimated_rows": max((sheet.max_row or 1)-1, 0)})
            except ReviewError as exc:
                result.append({"name": sheet.title, "valid": False, "fields": {}, "error": str(exc)})
        if brand is not None:
            for sheet in result:
                sheet.setdefault('headers', [])
                sheet.setdefault('estimated_rows', None)
                sheet['price_flag_options'] = []
                if sheet['valid']:
                    store_for_brand(brand)
                    flags = _workbook_filter_values(book, sheet['name'], sheet['fields']['flag'], brand)
                    sheet['price_flag_options'] = [
                        dict(value=item['key'][2:], count=item['count']) for item in flags['values']
                        if item['key'].startswith('s:') and item['key'][2:]
                    ]
        return result
    finally:
        book.close()


def read_filter_values(path: Path, sheet_name: str, column_index: int, brand: str,
                       config: SheetFilter | None = None) -> dict:
    store_for_brand(brand)
    book=open_read_only(path)
    try:
        return _workbook_filter_values(book, sheet_name, column_index, brand, config)
    finally:
        book.close()


def _workbook_filter_values(book, sheet_name: str, column_index: int, brand: str,
                            config: SheetFilter | None = None) -> dict:
    if sheet_name not in book.sheetnames:raise ReviewError('工作表不存在')
    rows=book[sheet_name].iter_rows(values_only=True);headers=next(rows,());fields=map_headers(headers)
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
        if config:
            flag=row[fields['flag']]
            if not isinstance(flag,str) or flag.strip() not in config.price_flags:continue
            if not all(filter_value_key(row[index]) in values for index,values in accepted):continue
        counts[filter_value_key(row[column_index])]+=1
    return {'sheet_name':sheet_name,'column_index':column_index,'header':headers[column_index].strip(),
            'values':[{'key':key,'label':filter_value_label(key),'count':count}
                      for key,count in sorted(counts.items(),key=lambda item:(filter_value_label(item[0]),item[0]))]}


def read_selected_sheets(path: Path, sheets: list[str], brand: str = "ANF", stage_sheets: list[str] | None = None,
                         sheet_filters: tuple[SheetFilter, ...] = ()) -> list[SheetProducts]:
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
            rows = book[name].iter_rows(values_only=True)
            headers = next(rows, ())
            fields = map_headers(headers)
            config=configs.get(name,SheetFilter(name))
            validate_filter_columns(headers,fields,config,brand)
            accepted=[(rule.column_index,set(rule.values)) for rule in config.columns]
            stage_mode = bool(stage_sheets and name in stage_sheets)
            marker_columns = [i for i,v in enumerate(headers) if isinstance(v,str) and v.strip()=='sale专区']
            if stage_mode and len(marker_columns) != 1:
                raise ReviewError(f'{name} 累计核对需要唯一的 sale专区 表头（新增标记）')
            codes, new_codes, count = [], [], 0
            step_counts=[0]*(2+len(accepted))
            for number, row in enumerate(rows, 2):
                if not any(v is not None for v in row):
                    continue
                count += 1
                row_brand, flag = row[fields["brand"]], row[fields["flag"]]
                if not isinstance(row_brand, str) or not row_brand.strip() or not isinstance(flag, str) or not flag.strip():
                    raise ReviewError(f"{name} 第 {number} 行 Brand 或 Price Flag 缺失/异常")
                if row_brand.strip()!=brand:continue
                step_counts[0]+=1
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
                        if stage_mode:
                            marker = row[marker_columns[0]]
                            if marker is not None and (not isinstance(marker,str) or marker.strip() not in ('','Y-新增')):
                                raise ReviewError('sale专区 仅接受空白或 Y-新增，未知标记需确认')
                            if isinstance(marker,str) and marker.strip()=='Y-新增':
                                new_codes.append(code)
                    except ReviewError as exc:
                        raise ReviewError(f"{name} 第 {number} 行：{exc}") from exc
            if not codes:
                steps=[f'Brand={brand}：{step_counts[0]}行',
                       f'Price Flag={",".join(config.price_flags)}：{step_counts[1]}行']
                for i,rule in enumerate(config.columns,2):
                    labels='/'.join(filter_value_label(v) for v in rule.values[:3])+('等' if len(rule.values)>3 else '')
                    steps.append(f'{get_column_letter(rule.column_index+1)}·{headers[rule.column_index].strip()}={labels}：{step_counts[i]}行')
                raise ReviewError(f'{name} 没有满足全部条件的有效商品；递进筛选：'+ ' → '.join(steps))
            descriptions=tuple({'column_index':rule.column_index,'header':headers[rule.column_index].strip(),
                                'values':[{'key':key,'label':filter_value_label(key)} for key in rule.values]}
                               for rule in config.columns)
            output.append(SheetProducts(name, count, tuple(codes), tuple(new_codes) if stage_mode else None,
                                        config.price_flags,descriptions))
        return output
    finally:
        book.close()

"""Read-only XLSX inspection and explicit column mapping. Column indexes are 1-based."""
import io
import re

import openpyxl
from openpyxl.utils import get_column_letter

NAME_HEADERS = {'商品名称', '商品名', '产品名称', '规格', '规格名称', 'SKU名称', '品名'}
PRICE_HEADERS = {'报名价', '报名价格', '活动价', '闪降活动价', '申报价', '价格'}
ID_HEADERS = {'商品ID', '商品id', '商品编号', '产品ID', '产品编号', '链接ID'}

def label(value):
    return str(value).strip() if value is not None else ''

def merged_values(ws):
    merged = {}
    for area in ws.merged_cells.ranges:
        for row in ws.iter_rows(min_row=area.min_row, max_row=area.max_row,
                                min_col=area.min_col, max_col=area.max_col):
            for cell in row:
                merged[(cell.row, cell.column)] = ws.cell(area.min_row, area.min_col).value
    return merged

def column_hidden(ws, index):
    return any(dim.hidden and (dim.min or 1) <= index <= (dim.max or dim.min or 1)
               for dim in ws.column_dimensions.values())

def suggested(ws):
    for row in ws.iter_rows(max_row=min(ws.max_row, 100)):
        names = [label(c.value) for c in row]
        name_col = next((i + 1 for i, text in enumerate(names) if text in NAME_HEADERS), None)
        price_col = next((i + 1 for i, text in enumerate(names) if text in PRICE_HEADERS), None)
        if name_col and price_col:
            id_col = next((i + 1 for i, text in enumerate(names) if text in ID_HEADERS), None)
            fallback = None
            if column_hidden(ws, name_col):
                end_col = min(price_col, id_col or price_col)
                candidates = [c for c in range(1, end_col) if c != name_col and not column_hidden(ws, c)
                              and any(isinstance(ws.cell(n, c).value, str) and label(ws.cell(n, c).value)
                                      for n in range(row[0].row + 1, min(ws.max_row, row[0].row + 15) + 1))]
                if len(candidates) == 1:
                    fallback = candidates[0]
            return dict(headerRow=row[0].row, nameColumn=name_col, priceColumn=price_col,
                        idColumn=id_col, fallbackNameColumn=fallback)
    return dict(headerRow=1, nameColumn=None, priceColumn=None, idColumn=None)

def preview(ws, header_row):
    if type(header_row) is not int or not 1 <= header_row <= ws.max_row:
        raise ValueError('表头行必须在所选工作表的有效行号范围内。')
    return dict(name=ws.title, rowCount=ws.max_row, columnCount=ws.max_column,
                headerRow=header_row,
                columns=[dict(index=i, letter=get_column_letter(i), label=label(ws.cell(header_row, i).value), hidden=column_hidden(ws, i))
                         for i in range(1, ws.max_column + 1)],
                preview=[dict(row=n, cells=[ws.cell(n, i).value for i in range(1, ws.max_column + 1)])
                         for n in range(header_row, min(ws.max_row, header_row + 5) + 1)])

def extract_mapped(ws, options):
    header_row = options.get('headerRow')
    preview(ws, header_row)
    name_col, price_col, id_col = (options.get(k) for k in ('nameColumn', 'priceColumn', 'idColumn'))
    fallback_col = options.get('fallbackNameColumn')
    columns = [name_col, price_col] + ([] if id_col is None else [id_col]) + ([] if fallback_col is None else [fallback_col])
    if any(type(c) is not int or not 1 <= c <= ws.max_column for c in columns):
        raise ValueError('请为商品名称、报名价选择有效列；商品ID列可选。')
    if len(set(columns)) != len(columns):
        raise ValueError('商品名称、备用规格、商品ID、报名价不能选择同一列。')
    merged = merged_values(ws)
    name_header, price_header = label(ws.cell(header_row, name_col).value), label(ws.cell(header_row, price_col).value)
    out = []
    for n in range(header_row + 1, ws.max_row + 1):
        value = lambda c: merged.get((n, c), ws.cell(n, c).value) if c is not None else None
        name, price, pid = value(name_col), value(price_col), value(id_col)
        name_source_col = name_col
        if not label(name) and fallback_col is not None and re.fullmatch(r'[¥￥]?\s*\d[\d,]*(?:\.\d+)?', label(price)):
            name = value(fallback_col)
            name_source_col = fallback_col
        if not label(name):
            if re.fullmatch(r'[¥￥]?\s*\d[\d,]*(?:\.\d+)?', label(price)):
                raise ValueError(f'第{n}行有报名价但缺少商品名称；请选择备用规格列，不能跳过该行。')
            continue
        repeated = (name_header and price_header and label(name) == name_header and label(price) == price_header)
        if repeated or label(name) in NAME_HEADERS and label(price) in PRICE_HEADERS:
            continue
        if isinstance(pid, float) and pid.is_integer():
            pid = int(pid)
        out.append(dict(key=f'{ws.title}:{n}', sheet=ws.title, row=n,
                        name=label(name), productId=label(pid), price=price, nameColumn=name_source_col))
    return out

def read_workbook(raw, options=None):
    options = options or {}
    wb = openpyxl.load_workbook(io.BytesIO(raw), data_only=True, keep_links=False)
    mode = options.get('mode', 'auto')
    if mode == 'inspect':
        sheets = [dict(name=ws.title, rowCount=ws.max_row, columnCount=ws.max_column,
                       suggestion=suggested(ws)) for ws in wb]
        chosen = next((s for s in sheets if s['suggestion']['nameColumn'] and s['suggestion']['priceColumn']), sheets[0])
        return dict(sheets=sheets, selected=preview(wb[chosen['name']], chosen['suggestion']['headerRow']))
    if mode in ('preview', 'mapped'):
        sheet = options.get('sheet')
        if sheet not in wb.sheetnames:
            raise ValueError('所选工作表不存在，请重新选择。')
        if mode == 'preview':
            return preview(wb[sheet], options.get('headerRow'))
        rows = extract_mapped(wb[sheet], options)
    elif mode == 'auto':
        rows = []
        for ws in wb:
            suggestion = suggested(ws)
            if suggestion['nameColumn'] and suggestion['priceColumn']:
                rows.extend(extract_mapped(ws, suggestion))
    else:
        raise ValueError('不支持的表格读取模式。')
    return dict(rows=rows, warnings=[] if rows else ['所选表头下没有可导入的商品数据，请检查工作表、表头行和列对应。'])

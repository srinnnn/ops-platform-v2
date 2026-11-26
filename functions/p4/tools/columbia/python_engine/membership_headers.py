"""Detect headers in the user-selected sheet; preserve visible-row scope and matching."""
import re
import openpyxl
from openpyxl.utils import get_column_letter
from price_review.engine import Cell, Row, Table, read_table
from price_review.membership_engine import layout
from membership_identity import compare, RULE, COVERAGE
from price_review.storage import digest
from sap_identity import sap_text
from header_matching import canonical_headers

REQUIRED = ('Material SKU', 'SKU', 'Description')


def read_scope(path, sheet):
    before = digest(path)
    book = openpyxl.load_workbook(path, read_only=True, data_only=False, keep_links=False)
    try:
        if sheet not in book.sheetnames:
            raise ValueError(f'缺少所选品牌工作表「{sheet}」')
        worksheet = book[sheet]
        worksheet.reset_dimensions()
        candidates = []
        for number, cells in enumerate(worksheet.iter_rows(), 1):
            names = canonical_headers([c.value for c in cells], REQUIRED)
            if all(name in names for name in REQUIRED):
                candidates.append((number, names, [c.data_type for c in cells]))
        if not candidates:
            raise ValueError(f'工作表「{sheet}」未找到同时包含「Material SKU」「SKU」「Description」的表头行')
        if len(candidates) != 1:
            raise ValueError(f'工作表「{sheet}」找到多个表头行（' + '、'.join(str(c[0]) for c in candidates) + '），请保留唯一表头后重试')
        header_row, names, kinds = candidates[0]
        for name in REQUIRED:
            if names.count(name) != 1:
                raise ValueError(f'工作表「{sheet}」第{header_row}行表头「{name}」重复')
            if kinds[names.index(name)] in ('f', 'e'):
                raise ValueError(f'工作表「{sheet}」第{header_row}行表头「{name}」无效')
        positions = {name: names.index(name) for name in REQUIRED}
        table = Table(str(path), sheet, columns={name: get_column_letter(i+1) for name, i in positions.items()})
        hidden, end = layout(path, sheet, set(table.columns.values()))
        hidden_count = 0
        for number, cells in enumerate(worksheet.iter_rows(min_row=header_row+1, max_row=end, max_col=max(positions.values())+1), header_row+1):
            values = {name: Cell(cells[i].value, cells[i].data_type) if i < len(cells) else Cell() for name, i in positions.items()}
            if not any(c.value not in (None, '') for c in values.values()):
                continue
            if number in hidden:
                hidden_count += 1
                continue
            table.rows.append(Row(number, values))
        if not table.rows:
            raise ValueError('所选工作表没有已保存为可见状态的商品记录')
    finally:
        book.close()
    if digest(path) != before:
        raise ValueError('品牌文件读取期间发生变化，请重新预览')
    codes = []
    for row in table.rows:
        try:
            key = sap_text(row.cell('Material SKU'))
            if re.fullmatch(r'[A-Za-z0-9]{10}', key):
                codes.append(key)
        except ValueError:
            pass
    return table, {'sheet': sheet, 'header_row': header_row, 'header_columns': table.columns,
                   'visible_rows': len(table.rows), 'hidden_rows_excluded': hidden_count,
                   'distinct_codes': len(set(codes)), 'invalid_codes': len(table.rows)-len(codes),
                   'style_count': len({k[:7] for k in codes}),
                   'scope': '只读取所选工作表保存的可见商品记录；不自行按Y筛选',
                   'sha256': before, 'rule_version': RULE, 'coverage_rule': COVERAGE}


def inspect_scope(path, sheet):
    return read_scope(path, sheet)[1]


def review_selected(platform_path, brand_path, master_path, scope, confirmed):
    if not confirmed or not isinstance(scope, dict) or not isinstance(scope.get('sheet'), str):
        raise ValueError('请先选择工作表，预览并确认品牌可见商品范围')
    brand, actual = read_scope(brand_path, scope['sheet'])
    if actual != scope:
        raise ValueError('品牌文件、工作表或可见范围已变化，请重新预览确认')
    platform = read_table(platform_path, 'Sheet0', ('商品ID', '商品编码', '商品名称', '错误信息'), required_only=True)
    master = read_table(master_path, 'Sheet0', ('在售商品id', '商品编码', 'SKUID', '规格编码'), required_only=True)
    # Product names are auxiliary: old tables without names remain usable for
    # strict code+ID matching, while the empty-code fallback must verify names.
    if not master.errors:
        book=openpyxl.load_workbook(master_path,read_only=True,data_only=False,keep_links=False)
        try:
            sheet=book['Sheet0'];sheet.reset_dimensions();iterator=sheet.iter_rows()
            names=[str(c.value).strip() if c.value is not None else '' for c in next(iterator,())]
            if names.count('商品名称')==1:
                index=names.index('商品名称');rows={r.number:r for r in master.rows}
                for number,cells in enumerate(iterator,2):
                    if number in rows and index<len(cells):rows[number].cells['商品名称']=Cell(cells[index].value,cells[index].data_type)
        finally:book.close()
    return compare(platform, brand, master, actual, True)

"""Synthetic multi-sheet XLSX coverage for automatic and explicit header rows."""
from io import BytesIO
from zipfile import ZipFile

from openpyxl import Workbook
import pytest

from p4.tools.anf.anf import workbooks
from p4.tools.anf.anf.workbooks import (
    ColumnFilter, ReviewError, SheetFilter, inspect_workbook, read_filter_values, read_selected_sheets,
)


HEADERS = [' Brand ', 'Price Flag-2026-12-17', '商品编号', 'RP/RL', '分组', 'sale专区']


def fill_sheet(sheet, header_row):
    if header_row > 1:
        # Even a data-like preamble must not affect either price or column counts.
        sheet.append(['ANF', 'RL', 'IGNORE', 'RP', 'IGNORE'])
    for column, header in enumerate(HEADERS, 1):
        sheet.cell(header_row, column, header)
    sheet.append(['ANF', 'RL', 'A1', 'RP', 'A', 'Y-新增'])
    sheet.append(['ANF', 'RP', 'A2', 'RL', 'B'])
    sheet.append(['ANF', 'RL', 'A3', 'RL', 'C'])
    sheet.append(['HCO', 'RL', 'H1', 'RP', 'H', 'Y-新增'])
    sheet.append(['HCO', 'OTHER', 'H2', 'RP', 'D'])


@pytest.mark.parametrize('number', [1, 2, 3, 5, 20])
@pytest.mark.parametrize('brand,code,group,flags', [
    ('ANF', 'A1', 'A', [('RL', 2), ('RP', 1)]),
    ('HCO', 'H1', 'H', [('OTHER', 1), ('RL', 1)]),
])
def test_auto_and_manual_inspection_progressive_filters_and_preview(tmp_path, number, brand, code, group, flags):
    book = Workbook()
    fill_sheet(book.active, number)
    path = tmp_path / 'synthetic.xlsx'
    book.save(path)
    original = path.read_bytes()
    config = SheetFilter('Sheet', ('RL',), (ColumnFilter(3, ('s:RP',)),))
    for chosen in (None, number):
        sheet, = inspect_workbook(path, brand=brand, header_row=chosen)
        assert sheet['valid'] and sheet['header_row'] == number and sheet['estimated_rows'] == 5
        assert sheet['fields'] == {'brand': 0, 'flag': 1, 'code': 2}
        assert sheet['price_flag_options'] == [dict(value=v, count=n) for v, n in flags]
        options = read_filter_values(path, 'Sheet', 4, brand, config, header_row=chosen)
        assert options['values'] == [dict(key='s:' + group, label=group, count=1)]
        selected, = read_selected_sheets(path, ['Sheet'], brand, ['Sheet'], (config,), header_row=chosen)
        assert selected.codes == selected.new_codes == (code,)
        assert selected.data_rows == 5 and selected.applied_filters[0]['header'] == 'RP/RL'
    assert path.read_bytes() == original


def test_each_sheet_resolves_its_own_header_without_using_rp_rl_as_the_price_flag(tmp_path):
    book = Workbook()
    book.active.title = '汇总'
    book.active.append(['Brand', 'RP/RL', '商品编号'])
    book.create_sheet('空白')
    fill_sheet(book.create_sheet('一'), 1)
    fill_sheet(book.create_sheet('三'), 3)
    path = tmp_path / 'mixed.xlsx'
    book.save(path)
    inspected = inspect_workbook(path, brand='ANF')
    assert [s['valid'] for s in inspected] == [False, False, True, True]
    assert [s.get('header_row') for s in inspected] == [None, None, 1, 3]
    selected = read_selected_sheets(path, ['三', '一'])
    assert [s.codes for s in selected] == [('A1', 'A3'), ('A1', 'A3')]
    with pytest.raises(ReviewError, match='flag'):
        read_selected_sheets(path, ['汇总'])
    assert [s['valid'] for s in inspect_workbook(path, header_row=3)] == [False, False, False, True]


@pytest.mark.parametrize('duplicate', ['Brand', 'Price Flag', 'Price Flag-2026-12-18', '商品编号'])
def test_ambiguous_header_cannot_be_skipped_automatically(tmp_path, duplicate):
    book = Workbook()
    book.active.append([*HEADERS, duplicate])
    book.active.append(HEADERS)
    book.active.append(['ANF', 'RL', 'A'])
    path = tmp_path / 'ambiguous.xlsx'
    book.save(path)
    assert not inspect_workbook(path)[0]['valid']
    with pytest.raises(ReviewError, match='必须且只能出现一次'):
        read_selected_sheets(path, ['Sheet'])
    with pytest.raises(ReviewError, match='必须且只能出现一次'):
        read_filter_values(path, 'Sheet', 1, 'ANF')
    assert read_selected_sheets(path, ['Sheet'], header_row=2)[0].codes == ('A',)


def test_row_21_requires_an_explicit_choice_and_wrong_row_never_falls_back(tmp_path):
    book = Workbook()
    fill_sheet(book.active, 21)
    path = tmp_path / 'later.xlsx'
    book.save(path)
    for chosen in (None, 1, 20, 22, 1048576):
        assert not inspect_workbook(path, header_row=chosen)[0]['valid']
        with pytest.raises(ReviewError, match='表头'):
            read_filter_values(path, 'Sheet', 1, 'ANF', header_row=chosen)
        with pytest.raises(ReviewError, match='表头'):
            read_selected_sheets(path, ['Sheet'], header_row=chosen)
    assert inspect_workbook(path, header_row=21)[0]['header_row'] == 21
    assert read_selected_sheets(path, ['Sheet'], header_row=21)[0].codes == ('A1', 'A3')


def test_header_inspection_stops_at_first_match_or_twenty_rows(tmp_path, monkeypatch):
    from openpyxl.worksheet._read_only import ReadOnlyWorksheet

    book = Workbook()
    fill_sheet(book.active, 3)
    fill_sheet(book.create_sheet('超出自动范围'), 21)
    path = tmp_path / 'limit.xlsx'
    book.save(path)
    read = {}
    original = ReadOnlyWorksheet.iter_rows

    def observe(sheet, *args, **kwargs):
        for row in original(sheet, *args, **kwargs):
            read[sheet.title] = read.get(sheet.title, 0) + 1
            yield row

    monkeypatch.setattr(ReadOnlyWorksheet, 'iter_rows', observe)
    inspect_workbook(path)
    assert read == {'Sheet': 3, '超出自动范围': 20}
    read.clear()
    inspect_workbook(path, header_row=1000)
    assert read == {}


def test_last_excel_row_can_be_selected_for_an_empty_template(tmp_path):
    book = Workbook()
    for index, value in enumerate(HEADERS, 1):
        book.active.cell(1048576, index, value)
    path = tmp_path / 'last.xlsx'
    book.save(path)
    sheet, = inspect_workbook(path, brand='ANF', header_row=1048576)
    assert sheet['valid'] and sheet['header_row'] == 1048576
    assert sheet['estimated_rows'] == 0 and sheet['price_flag_options'] == []


@pytest.mark.parametrize('number', [0, -1, 1048577, True, False, '3', 3.0])
def test_invalid_manual_rows_rejected_before_opening_file(tmp_path, number):
    path = tmp_path / 'unavailable.xlsx'
    with pytest.raises(ReviewError, match='表头行'):
        inspect_workbook(path, header_row=number)
    with pytest.raises(ReviewError, match='表头行'):
        read_filter_values(path, 'Sheet', 1, 'ANF', header_row=number)
    with pytest.raises(ReviewError, match='表头行'):
        read_selected_sheets(path, ['Sheet'], header_row=number)


@pytest.mark.parametrize('cell,value', [('A8', None), ('B8', None), ('C8', 123)])
def test_diagnostics_retain_original_row_numbers(tmp_path, cell, value):
    book = Workbook()
    fill_sheet(book.active, 5)
    book.active[cell] = value
    path = tmp_path / 'bad-cell.xlsx'
    book.save(path)
    for chosen in (None, 5):
        with pytest.raises(ReviewError, match='第 8 行'):
            read_selected_sheets(path, ['Sheet'], header_row=chosen)


def test_implicit_coordinates_fallback_uses_the_chosen_header(tmp_path, monkeypatch):
    book = Workbook()
    fill_sheet(book.active, 5)
    original = BytesIO()
    book.save(original)
    path = tmp_path / 'implicit.xlsx'
    with ZipFile(original) as source, ZipFile(path, 'w') as dest:
        for name in source.namelist():
            content = source.read(name)
            if name == 'xl/worksheets/sheet1.xml':
                content = content.replace(b'<c r="A6"', b'<c', 1)
            dest.writestr(name, content)
    calls = []
    full_reader = workbooks._workbook_filter_values

    def observe(*args, **kwargs):
        calls.append(kwargs.get('header_row'))
        return full_reader(*args, **kwargs)

    monkeypatch.setattr(workbooks, '_workbook_filter_values', observe)
    for chosen in (None, 5):
        sheet, = inspect_workbook(path, brand='ANF', header_row=chosen)
        assert sheet['price_flag_options'] == [dict(value='RL', count=2), dict(value='RP', count=1)]
    assert calls == [5, 5]

"""Compare inspection against the full column-filter path on synthetic XLSX files."""
from io import BytesIO
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from openpyxl import Workbook, load_workbook
import pytest

from p4.tools.anf.anf import workbooks


def _mixed_storage(book, path):
    # openpyxl writes inline strings and no formula results. Supply both forms
    # of stored text and cached formulas as they appear in an Excel export.
    data = BytesIO()
    book.save(data)
    ns = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
    with ZipFile(data) as source, ZipFile(path, 'w') as target:
        for name in source.namelist():
            raw = source.read(name)
            if name == 'xl/worksheets/sheet1.xml':
                xml = ET.fromstring(raw)
                for address, index in [('AAA1', 0), ('AAA2', 1), ('AB2', 2), ('AB9', 2)]:
                    cell = xml.find(f".//{ns}c[@r='{address}']")
                    cell.remove(cell.find(ns + 'is'))
                    cell.set('t', 's')
                    ET.SubElement(cell, ns + 'v').text = str(index)
                for address, value in [('AAA12', 'HCO'), ('AB12', 'SALE'), ('AB14', 'RL')]:
                    cell = xml.find(f".//{ns}c[@r='{address}']")
                    cell.set('t', 'str')
                    cell.find(ns + 'v').text = value
                raw = ET.tostring(xml)
            elif name == '[Content_Types].xml':
                xml = ET.fromstring(raw)
                ET.SubElement(xml, '{http://schemas.openxmlformats.org/package/2006/content-types}Override',
                              PartName='/xl/sharedStrings.xml',
                              ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml')
                raw = ET.tostring(xml)
            elif name == 'xl/_rels/workbook.xml.rels':
                xml = ET.fromstring(raw)
                ET.SubElement(xml, '{http://schemas.openxmlformats.org/package/2006/relationships}Relationship',
                              Id='rIdStrings', Target='sharedStrings.xml',
                              Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings')
                raw = ET.tostring(xml)
            target.writestr(name, raw)
        strings = ET.Element(ns + 'sst')
        for value in ('Brand', 'ANF', 'RL', '', '  空格  ', '_x005F_测试', 'A&B'):
            ET.SubElement(ET.SubElement(strings, ns + 'si'), ns + 't').text = value
        rich = ET.SubElement(strings, ns + 'si')
        for value in ('原', '表'):
            ET.SubElement(ET.SubElement(rich, ns + 'r'), ns + 't').text = value
        target.writestr('xl/sharedStrings.xml', ET.tostring(strings))


@pytest.mark.parametrize('brand', ['ANF', 'HCO'])
def test_inspection_matches_full_column_filter(tmp_path, brand):
    book = Workbook()
    sheet = book.active
    sheet.title = '稀疏表'
    sheet['A1'], sheet['AB1'], sheet['AAA1'] = '商品编号', ' Price Flag-12 ', 'Brand'
    for row, owner, flag in [
        (2, 'ANF', 'RL'), (6, ' ANF ', ' RL '), (9, 'HCO', 'RL'),
        (10, 'HCO', 'RL'), (12, '="HCO"', '="SALE"'), (14, 'ANF', '="RL"'),
        (18, 'ANF', '  '), (21, None, 'OTHER'), (25, 'ANF', None),
        (26, 'HCO', 12), (27, 'HCO', True), (28, 'ANF', '="uncached"'),
        (30, 'ANF', 'A&B'), (32, ' HCO ', ' SALE '), (61, 'ANF', '0'),
    ]:
        sheet[f'AAA{row}'] = owner
        sheet[f'AB{row}'] = flag
        sheet[f'B{row}'] = 'ignored'
    other = book.create_sheet('内联')
    other.append(['Brand', '商品编号', 'Price Flag'])
    other.append(['HCO', 'A', 'Z'])
    book.create_sheet('重复价标列').append(['Price Flag', 'Brand', '商品编号', 'Price Flag-2'])
    book.create_sheet('缺品牌列').append(['Price Flag', '商品编号'])
    book.create_sheet('空表')
    path = tmp_path / 'synthetic.xlsx'
    _mixed_storage(book, path)

    inspected = workbooks.inspect_workbook(path, brand=brand)
    assert [s['name'] for s in inspected] == book.sheetnames
    assert [s['valid'] for s in inspected] == [True, True, False, False, False]
    assert inspected[0]['fields'] == {'code': 0, 'flag': 27, 'brand': 702}
    assert inspected[0]['price_flag_options'] == (
        [dict(value='0', count=1), dict(value='A&B', count=1), dict(value='RL', count=3)]
        if brand == 'ANF' else [dict(value='RL', count=2), dict(value='SALE', count=2)]
    )
    original = load_workbook(path, read_only=True, data_only=True, keep_links=False)
    optimized = workbooks.open_read_only(path)
    try:
        expected = original.worksheets[0]._shared_strings
        assert expected[-5:] == ['', '  空格  ', '_测试', 'A&B', '原表']
        assert optimized.worksheets[0]._shared_strings == expected
        for sheet, actual in zip(original, inspected, strict=True):
            headers = next(sheet.iter_rows(values_only=True), ())
            try:
                fields = workbooks.map_headers(headers)
            except workbooks.ReviewError as error:
                assert actual == dict(name=sheet.title, valid=False, fields={}, error=str(error),
                                      headers=[], estimated_rows=None, price_flag_options=[])
                continue
            values = workbooks._workbook_filter_values(original, sheet.title, fields['flag'], brand)['values']
            assert actual['price_flag_options'] == [
                dict(value=item['key'][2:], count=item['count']) for item in values
                if item['key'].startswith('s:') and item['key'][2:]
            ]
    finally:
        optimized.close()
        original.close()


@pytest.mark.parametrize('brand', ['ANF', 'HCO'])
def test_non_text_price_is_ignored_for_inspection_and_when_not_filtering(tmp_path, brand):
    from datetime import time
    book = Workbook()
    sheet = book.active
    sheet.append(['Brand', 'Price Flag', '商品编号'])
    sheet.append([brand, 'RL', '001'])
    sheet.append([brand, time(8, 30), '002'])
    path = tmp_path / 'time.xlsx'
    book.save(path)
    inspected, = workbooks.inspect_workbook(path, brand=brand)
    assert inspected['valid'] and inspected['price_flag_options'] == [dict(value='RL', count=1)]
    result, = workbooks.read_selected_sheets(path, ['Sheet'], brand,
                                              sheet_filters=(workbooks.SheetFilter('Sheet', ()),))
    assert result.codes == ('001', '002')
    with pytest.raises(workbooks.ReviewError, match='第 3 行 Price Flag'):
        workbooks.read_selected_sheets(path, ['Sheet'], brand)
    other = 'ANF' if brand == 'HCO' else 'HCO'
    assert workbooks.inspect_workbook(path, brand=other)[0]['price_flag_options'] == []

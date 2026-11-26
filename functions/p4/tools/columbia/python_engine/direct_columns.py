"""Source-2 header selection; reuse the unchanged direct-discount comparator."""
from price_review.engine import Cell, Row, Table, amount, read_table
from price_review.storage import digest
from header_matching import header_key, canonical_headers
from price_review.direct_engine import (SOURCE1_SHEET, SOURCE2_SHEET, SOURCE1_PRICE,
                                       PLATFORM_COLUMNS, MASTER_COLUMNS, compare)


def read_second(path, price_header, sheet_name=SOURCE2_SHEET):
    import openpyxl
    from openpyxl.utils import get_column_letter
    price_header = str(price_header or '').strip()
    if not price_header:
        raise ValueError('请填写原表2价格列的表头名称，例如：单件折扣')
    if header_key(price_header) in {header_key(n) for n in ('Material SKU', 'SKU', 'Description')}:
        raise ValueError('原表2价格表头不能使用商品身份字段')
    before = digest(path)
    book = openpyxl.load_workbook(path, read_only=True, data_only=False, keep_links=False)
    try:
        if sheet_name not in book.sheetnames:
            raise ValueError(f'原表2缺少工作表「{sheet_name}」')
        sheet = book[sheet_name]
        sheet.reset_dimensions()
        candidates = []
        for number, cells in enumerate(sheet.iter_rows(), 1):
            names = canonical_headers([c.value for c in cells], ('Material SKU', 'SKU', price_header))
            if all(name in names for name in ('Material SKU', 'SKU')):
                candidates.append((number, names, [c.data_type for c in cells]))
        if not candidates:
            raise ValueError('原表2未找到同时包含「Material SKU」和「SKU」的表头行')
        if len(candidates) != 1:
            raise ValueError('原表2找到多个商品表头行，请保留唯一表头后重试：' + '、'.join(str(c[0]) for c in candidates))
        header_row, names, kinds = candidates[0]
        required = ('Material SKU', 'SKU', price_header)
        for name in required:
            if names.count(name) != 1:
                raise ValueError(f'原表2第{header_row}行表头「{name}」' + ('不存在，请核实输入名称' if name not in names else '重复，无法确定列'))
            if kinds[names.index(name)] in ('f', 'e'):
                raise ValueError(f'原表2第{header_row}行表头「{name}」不是有效文本')
        mapping = {name: names.index(name) for name in required}
        table = Table(str(path), sheet_name, columns={name: get_column_letter(i+1) for name, i in mapping.items()})
        table.columns['单价'] = table.columns[price_header]
        samples = []
        invalid = 0
        for number, cells in enumerate(sheet.iter_rows(min_row=header_row+1), header_row+1):
            values = {name: Cell(cells[i].value, cells[i].data_type) if i < len(cells) else Cell() for name, i in mapping.items()}
            if not any(c.value not in (None, '') for c in values.values()):
                continue
            values['单价'] = values[price_header]
            table.rows.append(Row(number, values))
            try:
                amount(values['单价'])
            except ValueError:
                invalid += 1
            if len(samples) < 5:
                samples.append({'row': number, 'value': str(values['单价'].value) if values['单价'].value is not None else '（空）'})
        if not table.rows:
            raise ValueError('原表2表头下没有可复核的数据记录')
    finally:
        book.close()
    if digest(path) != before:
        raise ValueError('原表2读取期间发生变化，请重新预览')
    return table, {'sheet': sheet_name, 'header_row': header_row, 'header': price_header,
                   'column': table.columns['单价'], 'rows': len(table.rows),
                   'samples': samples, 'invalid_prices': invalid, 'sha256': before}


def inspect_second(path, price_header, sheet_name=SOURCE2_SHEET):
    return read_second(path, price_header, sheet_name)[1]


def first_header(worksheet):
    worksheet.reset_dimensions()
    candidates = []
    for number, cells in enumerate(worksheet.iter_rows(), 1):
        names = [str(c.value).strip() if c.value is not None else '' for c in cells]
        names = [name.upper() if name.casefold() in ('sap', 'sku') else name for name in names]
        if all(name in names for name in ('SAP', 'SKU')):
            candidates.append((number, names, [c.data_type for c in cells]))
    if len(candidates) != 1:
        raise ValueError('原表1未找到唯一的SAP、SKU表头行，请检查所选工作表')
    number, names, kinds = candidates[0]
    for name in ('SAP', 'SKU'):
        if names.count(name) != 1 or kinds[names.index(name)] in ('f', 'e'):
            raise ValueError('原表1身份表头重复或无效：'+name)
    return number, names, kinds


def inspect_first_columns(path, sheet_name):
    import openpyxl
    from openpyxl.utils import get_column_letter
    book = openpyxl.load_workbook(path, read_only=True, data_only=False, keep_links=False)
    try:
        if sheet_name not in book.sheetnames:
            raise ValueError('原表1找不到所选工作表，请重新选择')
        worksheet = book[sheet_name]
        header_row, names, kinds = first_header(worksheet)
        columns = [{'column': get_column_letter(i+1), 'header': name} for i, name in enumerate(names)
                   if name and name not in ('SAP', 'SKU') and kinds[i] not in ('f', 'e')]
        return {'sheet': sheet_name, 'header_row': header_row, 'columns': columns}
    finally:
        book.close()


def read_first(path, use_saved_sap=False, sheet_name=SOURCE1_SHEET, price_column=None):
    import openpyxl
    import re
    from openpyxl.utils import column_index_from_string, get_column_letter
    before = digest(path)
    first = Table(str(path), sheet_name)
    metadata = {'sha256': before, 'formula_rows': 0, 'valid_saved_results': 0, 'invalid_saved_results': 0, 'samples': []}
    book = openpyxl.load_workbook(path, read_only=True, data_only=False, keep_links=False)
    try:
        if sheet_name not in book.sheetnames:
            raise ValueError('原表1找不到所选工作表，请重新选择')
        worksheet = book[sheet_name]
        header_row, names, kinds = first_header(worksheet)
        if price_column is None:
            if names.count(SOURCE1_PRICE) != 1:
                raise ValueError('请先选择原表1价格列')
            price_index = names.index(SOURCE1_PRICE)
        else:
            column = str(price_column).strip().upper()
            if not re.fullmatch(r'[A-Z]{1,3}', column) or column_index_from_string(column) > 16384:
                raise ValueError('请选择有效的原表1价格列')
            price_index = column_index_from_string(column)-1
        if price_index >= len(names) or not names[price_index] or kinds[price_index] in ('f', 'e'):
            raise ValueError('原表1所选价格列的表头为空或无效')
        if price_index in (names.index('SAP'), names.index('SKU')):
            raise ValueError('原表1价格列不能选择SAP或SKU身份字段')
        mapping = {'SAP': names.index('SAP'), 'SKU': names.index('SKU'), SOURCE1_PRICE: price_index}
        first.columns = {name: get_column_letter(i+1) for name, i in mapping.items()}
        price_samples, invalid = [], 0
        for number, cells in enumerate(worksheet.iter_rows(min_row=header_row+1), header_row+1):
            values = {name: Cell(cells[i].value, cells[i].data_type) if i < len(cells) else Cell() for name, i in mapping.items()}
            if not any(c.value not in (None, '') for c in values.values()):
                continue
            first.rows.append(Row(number, values))
            try: amount(values[SOURCE1_PRICE])
            except ValueError: invalid += 1
            if len(price_samples) < 5:
                value = values[SOURCE1_PRICE].value
                price_samples.append({'row': number, 'value': str(value) if value is not None else '（空）'})
        if not first.rows:
            raise ValueError('原表1表头下没有可复核的数据记录')
        metadata.update(sheet=sheet_name, header_row=header_row, price_column=first.columns[SOURCE1_PRICE],
                        price_header=names[price_index], price_rows=len(first.rows),
                        price_samples=price_samples, invalid_prices=invalid)
    except ValueError as error:
        first.errors.append(str(error))
    finally:
        book.close()
    if digest(path) != before:
        raise ValueError('原表1读取期间发生变化，请重新预览')
    if not use_saved_sap or first.errors:
        return first, metadata
    index = column_index_from_string(first.columns['SAP'])-1
    formula_rows = {row.number: row for row in first.rows if row.cell('SAP').kind == 'f'}
    metadata['formula_rows'] = len(formula_rows)
    if formula_rows:
        book = openpyxl.load_workbook(path, read_only=True, data_only=True, keep_links=False)
        try:
            sheet = book[sheet_name];sheet.reset_dimensions()
            for number, cells in enumerate(sheet.iter_rows(min_row=header_row+1, max_col=index+1), header_row+1):
                row = formula_rows.get(number)
                if row is None:continue
                cell = cells[index] if index < len(cells) else None
                value = str(cell.value).strip() if cell is not None and cell.value is not None else ''
                valid = cell is not None and cell.data_type not in ('e', 'f') and bool(re.fullmatch(r'[A-Za-z0-9]{10}', value))
                if valid:
                    row.cells['SAP'] = Cell(value, 's')
                    metadata['valid_saved_results'] += 1
                else:
                    metadata['invalid_saved_results'] += 1
                if len(metadata['samples']) < 5:
                    metadata['samples'].append({'row': number, 'value': value if valid else '（无有效的已保存结果）'})
        finally:book.close()
    if digest(path) != before:
        raise ValueError('原表1读取期间发生变化，请重新预览')
    return first, metadata


def inspect_direct(second_path, price_header, first_path=None, use_saved_sap=False, first_sheet=SOURCE1_SHEET, first_price_column=None, second_sheet=SOURCE2_SHEET):
    result = inspect_second(second_path, price_header, second_sheet)
    if use_saved_sap:
        if not first_path:raise ValueError('请先选择品牌原表1')
        first, metadata = read_first(first_path, True, first_sheet, first_price_column)
        if first.errors:raise ValueError('原表1：'+'；'.join(first.errors))
        result['source1_saved_sap'] = metadata
    return result


def review_selected(platform_path, first_path, second_path, master_path, price_header, selection, confirmed, use_saved_sap=False, first_sheet=SOURCE1_SHEET, first_price_column=None, second_sheet=SOURCE2_SHEET):
    if not confirmed or not isinstance(selection, dict):
        raise ValueError('请先预览并确认原表2表头和价格列')
    second, actual = read_second(second_path, price_header, second_sheet)
    first, first_meta = read_first(first_path, use_saved_sap, first_sheet, first_price_column)
    if use_saved_sap:actual['source1_saved_sap'] = first_meta
    if actual != selection:
        raise ValueError('原表文件、工作表或价格列已变化，请重新预览确认')
    platform = read_table(platform_path, 'Sheet0', PLATFORM_COLUMNS, required_only=True)
    master = read_table(master_path, 'Sheet0', MASTER_COLUMNS, required_only=True)
    result = compare(platform, first, second, master)
    # The shared desktop comparator keeps legacy provenance labels. Only the
    # browser adapter adjusts them to the user's actual selected location.
    for record in result.records:
        if record.price_source in ('原表1','原表2'):
            source = first if record.price_source == '原表1' else second
            record.source_sheet = source.sheet;record.source_column = source.columns.get(SOURCE1_PRICE if record.price_source == '原表1' else '单价', '')
    for record in result.mapping_records:
        if record.get('source') in ('原表1','原表2'):
            source = first if record['source'] == '原表1' else second
            record.update(source_sheet=source.sheet, source_column=source.columns.get(SOURCE1_PRICE if record['source'] == '原表1' else '单价', ''))
    result.summary['source2_selection'] = actual
    if use_saved_sap:
        result.summary['source1_saved_sap'] = first_meta
        result.summary['source1_sap_rule'] = '使用用户确认已更新保存的SAP公式结果；未计算公式或访问外部工作簿；空或无效缓存仍待确认'
    return result

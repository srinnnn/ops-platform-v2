"""Browser coupon review: selected source column -> complete style name suffix."""
import collections
import re

import openpyxl
from openpyxl.utils import column_index_from_string, get_column_letter
from .workbooks import digest
from .coupon_rules import validate_capture, compare_usage_rule

RULE = 'coupon-selected-column-fixed-id-single-pass-amount-v3'
TARGETS = {'满2000减200': '68114886', '满1000减100': '68116882'}
STYLE = re.compile(r'(?=[A-Z0-9-]*[0-9])[A-Z]+[A-Z0-9]*(?:-[A-Z0-9]+)*', re.ASCII)
SUFFIX = re.compile(r'(?<![A-Za-z0-9-])([A-Z]+[A-Z0-9]*(?:-[A-Z0-9]+)*)\s*$', re.ASCII)


def column_number(column):
    column = str(column or '').strip().upper()
    if not re.fullmatch(r'[A-Z]{1,3}', column):
        raise ValueError('请选择 JDE Style 所在的 Excel 列')
    number = column_index_from_string(column)
    if number > 16384:
        raise ValueError('请选择 JDE Style 所在的 Excel 列')
    return number


def open_sheet(path, sheet):
    book = openpyxl.load_workbook(path, read_only=True, data_only=False, keep_links=False)
    if sheet not in book.sheetnames:
        book.close()
        raise ValueError('找不到所选工作表，请重新选择')
    ws = book[sheet]
    ws.reset_dimensions()
    return book, ws


def inspect_columns(path, sheet):
    book, ws = open_sheet(path, sheet)
    columns = {}
    try:
        for cells in ws.iter_rows():
            for index, cell in enumerate(cells, 1):
                value = str(cell.value) if cell.value is not None else ''
                if not value.strip():
                    continue
                item = columns.setdefault(index, {'column': get_column_letter(index), 'samples': []})
                if len(item['samples']) < 3:
                    item['samples'].append(value[:70])
    finally:
        book.close()
    return {'sheet': sheet, 'columns': [columns[k] for k in sorted(columns)]}


def read_selected(path, sheet, column):
    number = column_number(column)
    before = digest(path)
    book, ws = open_sheet(path, sheet)
    cells = []
    try:
        for row, values in enumerate(ws.iter_rows(min_col=number, max_col=number), 1):
            cell = values[0]
            if cell.value is not None and str(cell.value).strip():
                cells.append((row, cell.value, cell.data_type))
    finally:
        book.close()
    if digest(path) != before:
        raise ValueError('原表读取期间发生变化，请重新预览')
    if not cells:
        raise ValueError('所选列没有内容，请重新选择 JDE Style 列')
    # A JDE Style header may follow title/blank rows. With other headings,
    # only the first nonempty text cell is treated as a heading.
    headers = [r for r, v, kind in cells if kind not in ('f', 'e') and str(v).strip().casefold() == 'jde style']
    if len(headers) > 1:
        raise ValueError('所选列存在多个 JDE Style 表头，请保留一个数据表后重试')
    header_row = headers[0] if headers else 0
    if not headers and isinstance(cells[0][1], str) and cells[0][2] not in ('f', 'e') and not STYLE.fullmatch(cells[0][1].strip()) and not re.match(r'[A-Za-z]{2}\d', cells[0][1].strip()):
        header_row = cells[0][0]
    rows, styles, issues = [], {}, []
    for row, value, kind in cells:
        if row <= header_row:
            continue
        style = value.strip() if isinstance(value, str) else ''
        if kind in ('f', 'e') or not STYLE.fullmatch(style):
            issues.append({'row': row, 'reason': '所选列须为完整款号（大写字母、数字，可含连字符）；公式、错误或其他内容不能作为款号'})
            continue
        rows.append({'row': row, 'style': style})
        styles.setdefault(style, []).append(row)
    if not styles:
        raise ValueError('所选列没有有效的完整款号，例如 AE8888、RCS673、CCN-071；请检查工作表和列')
    selection = {'sheet': sheet, 'column': get_column_letter(number), 'header_row': header_row,
                 'header': str(next((v for r, v, _ in cells if r == header_row), '无表头')),
                 'brand_rows': len(rows), 'brand_styles': len(styles), 'invalid_rows': len(issues),
                 'samples': rows[:8], 'sha256': before, 'rule_version': RULE,
                 'scope': '读取所选列全部非空商品行（含隐藏行），款号去重；不按申请券字段筛选'}
    return {'rows': rows, 'styles': styles, 'issues': issues, 'selection': selection}


def inspect_selection(path, sheet, column):
    return read_selected(path, sheet, column)['selection']


def review_selected(path, selection, confirmed, coupons):
    if not confirmed or not isinstance(selection, dict):
        raise ValueError('请先预览并确认优惠券原表的工作表和款号列')
    brand = read_selected(path, selection.get('sheet'), selection.get('column'))
    if brand['selection'] != selection:
        raise ValueError('文件或款号列选择发生变化，请重新预览并确认')
    if not isinstance(coupons, list):
        raise ValueError('优惠券尚未采集完成')
    validate_capture(coupons)
    if any(coupon['id'] != TARGETS[coupon['name']] for coupon in coupons):
        raise ValueError('优惠券ID与指定范围不符：仅复核满2000减200（68114886）和满1000减100（68116882）')
    records, summaries = [], []
    for coupon in coupons:
        by_style, unrecognized = {}, 0
        for product in coupon['products']:
            match = SUFFIX.search(product['name'])
            if match:
                by_style.setdefault(match[1], []).append({
                    key: product[key] for key in ('id', 'name', 'page')
                })
            else:
                unrecognized += 1
        current = []
        for style, source_rows in brand['styles'].items():
            products = by_style.get(style, [])
            covered = coupon['mode'] == '全部商品' or bool(products)
            current.append({'coupon': coupon['name'], 'coupon_id': coupon['id'], 'style': style,
                            'brand_rows': source_rows, 'products': products,
                            'status': '匹配' if covered else '缺失',
                            'reason': ('适用全部商品，覆盖原表款号' if coupon['mode'] == '全部商品' else
                                       '商品名称末尾完整款号与原表一致' if covered else '后台商品名称末尾未找到该完整款号')})
        for issue in brand['issues']:
            current.append({'coupon': coupon['name'], 'coupon_id': coupon['id'], 'style': '',
                            'brand_rows': [issue['row']], 'products': [], 'status': '待确认', 'reason': issue['reason']})
        counts = dict(collections.Counter(r['status'] for r in current))
        summaries.append({'coupon': coupon['name'], 'coupon_id': coupon['id'], 'mode': coupon['mode'],
                          'status': '款号覆盖通过' if all(r['status'] == '匹配' for r in current) else '存在差异 / 待确认',
                          'brand_styles': len(brand['styles']), 'matched_styles': counts.get('匹配', 0),
                          'missing_styles': counts.get('缺失', 0), 'unresolved_styles': counts.get('待确认', 0),
                          'unrecognized_products': unrecognized, 'products': len(coupon['products'])})
        records.extend(current)
    rules = [compare_usage_rule(c) for c in coupons]
    for summary, rule in zip(summaries, rules):
        summary.update(product_status=summary['status'], rule_status=rule['status'])
        summary['status'] = '款号及券金额核对通过' if summary['product_status'] == '款号覆盖通过' and rule['status'] == '一致' else '存在差异 / 待确认'
    return {'summary': {'status': '款号及券金额核对通过' if all(c['status'] == '款号及券金额核对通过' for c in summaries) else '存在差异 / 待确认',
                        'brand_rows': len(brand['rows']), 'brand_styles': len(brand['styles']),
                        'brand_selection': brand['selection'], 'rule_version': RULE,
                        'direction': '原表去重完整款号 → 每张优惠券商品名称末尾完整款号',
                        'counts': dict(collections.Counter(r['status'] for r in records)), 'coupons': summaries,
                        'rule_counts': dict(collections.Counter(r['status'] for r in rules))},
            'records': records, 'rule_records': rules}

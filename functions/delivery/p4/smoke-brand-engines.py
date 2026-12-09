"""Verify the packaged server engines using synthetic workbook bytes only."""
from io import BytesIO
from openpyxl import Workbook
from p4.brand_engines import review_rapido, review_columbia, preview_columbia, summarize_review
import subprocess


def book(name, rows):
    workbook = Workbook()
    workbook.active.title = name
    for row in rows:
        workbook.active.append(row)
    stream = BytesIO()
    workbook.save(stream)
    workbook.close()
    return stream.getvalue()


assert subprocess.check_output(['node', '--version'], text=True).strip().startswith('v24.')
result = review_rapido('price', {
    'price': book('price', [['SPU', '吊牌价', '页面价'], ['SYNTHETIC', 100, 80]]),
    'backend': book('backend', [['款号', 'SKU', '吊牌价', '售价'], ['SYNTHETIC', '001', 100, 80]]),
}, {})
assert summarize_review('rapido', result) == {'complete': True, 'outcome': 'PASS'}
preview = preview_columbia('coupon', {'brand': book('coupon', [['JDE Style'], ['AB1234']])}, {'sheet': 'coupon', 'column': 'A'})
assert preview['samples'][0]['style'] == 'AB1234'
# Execute Columbia's original Python calculator too, rather than only importing it.
from openpyxl import Workbook
workbook = Workbook()
workbook.remove(workbook.active)
for name in ('排期-正价', '排期-奥莱'):
    sheet = workbook.create_sheet(name)
    for row in [['title'], ['日期', '发布时间', '分类', '投放社群', '参考文案'], ['11/19', '09:00', 'type', name, 'SYNTHETIC']]:
        sheet.append(row)
stream = BytesIO()
workbook.save(stream)
workbook.close()
capture = {'collection_complete': True, 'records': [{'id': '123', 'name': '1119正价', 'start': '2026-11-19', 'end': '2026-11-19', 'speech': 'SYNTHETIC', 'status': '生效中'}]}
assert summarize_review('columbia', review_columbia('web', {'brand': stream.getvalue()}, {'year': 2026, 'confirmed': True}, capture)) == {'complete': True, 'outcome': 'PASS'}
print('P4 server engine runtime: PASS (synthetic inputs)')

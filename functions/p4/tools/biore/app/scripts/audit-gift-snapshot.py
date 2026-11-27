"""Independently inspect saved official XLSX bytes; never changes the live journal."""
import argparse
import hashlib
import io
import json
import sqlite3
from collections import Counter, defaultdict
from pathlib import Path

from openpyxl import load_workbook

parser=argparse.ArgumentParser()
parser.add_argument('data',type=Path)
parser.add_argument('run')
parser.add_argument('output',type=Path)
args=parser.parse_args()
db=sqlite3.connect((args.data.resolve()/'review.sqlite3').as_uri()+'?mode=ro',uri=True)
def entity(kind,key):
    return json.loads(db.execute('select document from entities where kind=? and id=?',(kind,key)).fetchone()[0])
def content(sha):
    raw=(args.data/'objects'/sha).read_bytes()
    assert hashlib.sha256(raw).hexdigest()==sha
    return raw
run=entity('run',args.run);plan=entity('plan',run['plan_id'])
observed={o['entry_id']:o for o in run['observations'] if o['module']=='gift'}
sample=next(iter(observed.values()))
exports=[];actual=defaultdict(lambda:defaultdict(int));titles=defaultdict(dict);locations=defaultdict(list)
for sha in sample['data']['export_artifacts']:
    book=load_workbook(io.BytesIO(content(sha)),data_only=True)
    rows=0
    for sheet in book:
        assert sheet['A1'].value=='商品ID' and 'SKU' in str(sheet['B1'].value)
        for n,(item,sku,gifts,*_) in enumerate(sheet.iter_rows(min_row=2,values_only=True),2):
            if item is None:continue
            rows+=1;key=(str(item),str(sku))
            locations[key].append({'artifact_id':sha,'cell':f'{sheet.title}!A{n}:C{n}'})
            for gift in str(gifts).split('|'):
                gid,gsid,quantity,title=gift.split(',',3)
                actual[key][(gid,gsid)]+=int(quantity);titles[key][(gid,gsid)]=title
    exports.append({'artifact_id':sha,'filename':entity('artifact',sha)['name'],'rows':rows})
books={};details=[];differences=[];id_differences=[]
results={x['entry_id']:x for x in run['report']['results'] if x['module']=='gift'}
for entry in plan['entries']:
    key=(entry['item_id'],entry['sku_id']);o=observed[entry['id']];result=results[entry['id']]
    expected_actual=sorted((gid,gsid,count,titles[key][(gid,gsid)]) for (gid,gsid),count in actual[key].items())
    saved_actual=sorted((g['gift_id'],g.get('gift_sku_id','0'),g['quantity'],g['title']) for g in o['data']['gifts'])
    if saved_actual!=expected_actual:differences.append(entry['id'])
    source=entry['source'];sha=source['artifact_id']
    if sha not in books:books[sha]=load_workbook(io.BytesIO(content(sha)),data_only=True)
    sheet=books[sha][source['sheet']]
    original={f:sheet[c].value for f,c in source['cells'].items() if f in {'item_id','sku_id','gift'}}
    if str(original['item_id'])!=entry['item_id'] or (str(original['sku_id']) if original['sku_id'] is not None else None)!=entry['sku_id']:id_differences.append(entry['id'])
    if result['status']=='FAIL':
        details.append({'item_id':entry['item_id'],'sku_id':entry['sku_id'],'standard_cell':source['sheet']+'!'+source['cells']['gift'],
                        'original_standard':original['gift'],'expected':entry['expected_gift_names'],
                        'exact_export_rows':locations[key],
                        'other_exported_sku_ids':sorted({sku for item,sku in actual if item==entry['item_id'] and sku!=entry['sku_id']})})
report={'run_id':run['id'],'plan_id':plan['id'],'captured_at':sample['captured_at'],'ended_at':run['ended_at'],
        'scope':'本轮已保存的商品/SKU买赠官方导出；不代表全部赠送渠道或当前实时后台',
        'exports':exports,'entries_checked':len(plan['entries']),'independent_export_differences':differences,'source_id_differences':id_differences,
        'gift_counts':dict(Counter(r['status'] for r in results.values())),
        'failure_standard_counts':dict(Counter(d['original_standard'] for d in details)),'failures':details}
args.output.parent.mkdir(parents=True,exist_ok=True)
args.output.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
print(json.dumps({k:v for k,v in report.items() if k not in {'failures','failure_standard_counts'}},ensure_ascii=True))
assert not differences and not id_differences

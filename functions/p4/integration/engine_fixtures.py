"""Synthetic inputs executed by original business engines, never merchant data."""
import dataclasses,hashlib,importlib.abc,importlib.util,json,os,subprocess,sys
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]/'tools'
for p in (ROOT/'anf',ROOT/'biore/app/backend',ROOT/'rituals/src',ROOT/'columbia/python_engine'):
    if str(p) not in sys.path:sys.path.insert(0,str(p))

def run(tool,*,mismatch=False,incomplete=False):
    if tool=='anf':
        from anf.domain import compare_products
        details=compare_products('synthetic',['SYNTHETIC01'],[] if incomplete else ['OTHER' if mismatch else 'SYNTHETIC01'])
        return {'outcome':'UNKNOWN' if incomplete else 'PASS' if details['status']=='MATCH' else 'FAIL','complete':not incomplete,'details':details}
    if tool=='biore':
        from biore_review.models import Entry
        from biore_review.engine import calculate
        details=calculate(Entry(id='fixture',item_id='123456',activity_price='100',target_price='99' if mismatch else '100',calculation_confirmed=not incomplete))
        return {'outcome':details['status'],'complete':not incomplete,'details':details}
    if tool=='rituals':
        from rituals_audit.models import StandardRow,ProductBinding,Snapshot,Action
        from rituals_audit.engine import verify
        row=StandardRow(code='001122',name='SYNTHETIC',specification='single',price_minor=10000,channels=['mini_program'],source_regions=[{'document_sha256':'a'*64,'page':1,'bbox':[0,0,.5,.5],'text':'synthetic','method':'text'}])
        binding=ProductBinding(batch_id='fixture',standard_id='std',channel='mini_program',shop_id='shop',product_id='product',expected_codes=['001122'])
        snap=Snapshot(channel='mini_program',shop_id='shop',product_id='product',stage='live',page_url='https://weisas-admin.baozun.com/newframe/#/commodity/price',adapter_version='synthetic-1',complete=not incomplete,page_supported=True,declared_sku_count=1,skus=[{'sku_id':'sku','sku_code':'001122','specification':'single','price_minor':9900 if mismatch else 10000}])
        details=verify([row],binding,snap,Action.INSPECT).model_dump(mode='json')
        return {'outcome':'UNKNOWN' if details['status']=='INCOMPLETE' else details['status'],'complete':not incomplete,'details':details}
    if tool=='columbia':
        from price_review.engine import Cell,Row,Table,compare,PASS_STATUS
        def row(d):return Row(2,{k:Cell(v,'s') for k,v in d.items()})
        brand=Table('synthetic-brand','brand',[row({'SAP#':'1234567001','SAP Style':'1234567','活动价':'100'})])
        platform=Table('synthetic-platform','Sheet0',[row({'商品ID':'123','商品编码':'1234567','商品名称':'SYNTHETIC','SKUID':'456','规格值':'001 黑色,M','活动价':'99' if mismatch else '100'})])
        details=compare(platform,brand,all_sizes_confirmed=not incomplete).to_dict()
        return {'outcome':'UNKNOWN' if incomplete else 'PASS' if details['summary']['status']==PASS_STATUS else 'FAIL','complete':not incomplete,'details':details}
    if tool=='rapido':
        script=Path(__file__).with_name('rapido-fixture.mjs')
        p=subprocess.run(['node',str(script),str(ROOT/'rapido/price-review.js'),str(mismatch).lower(),str(incomplete).lower()],capture_output=True,text=True,encoding='utf-8',timeout=30,check=True)
        return json.loads(p.stdout)
    raise ValueError('UNKNOWN_TOOL')

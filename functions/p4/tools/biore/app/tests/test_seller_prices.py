"""Constructed receipts exercise price semantics; never presented as live evidence."""
import io
import zipfile
from copy import deepcopy
from datetime import datetime,timedelta,timezone
import pytest
from biore_review.api import create_app
from biore_review.models import Observation
from biore_review.engine import compare_observation
from biore_review.seller_prices import ENDPOINT,LABEL
from biore_review.store import canonical,digest,now
from test_core import plan,obs

def common_plan(**changes):
    values=dict(modules=['price'],price_tolerance='10',price_source='seller_common',price_label=LABEL,seller_price_basis_confirmed=True)
    values.update(changes)
    return plan(**values)

def price_obs(price='79.80'):
    o=obs(source_url=ENDPOINT)
    discount={'title':'优惠','name':'商品券','description':'测试组成','amount':'29.20','active':True,'addition':False}
    sku={'sku_id':'5724392456314','title':'测试SKU','origin_price':'198','activity_price':'109','price':price,'discounts':[discount],'extra_discounts':[]}
    from decimal import Decimal
    discount['amount']=str(Decimal('109')-Decimal(price))
    p={'item_id':'885297524864','can_show':True,'sku_present':True,'skus':[sku]}
    o['data'].update(price_source='seller_common',label=LABEL,price_receipt={'query':{'endpoint':ENDPOINT,'method':'GET','params':{'itemId':p['item_id']}},'received_at':o['captured_at'],'payload':p,'fields_sha256':digest(canonical(p).encode())})
    return o

def rehash(o):
    r=o['data']['price_receipt'];r['fields_sha256']=digest(canonical(r['payload']).encode())

@pytest.mark.parametrize('price,status',[('79.80','PASS'),('69.80','PASS'),('89.80','PASS'),('69.79','FAIL'),('89.81','FAIL')])
def test_common_exact_ten_boundary_and_activity_base(price,status):
    p=common_plan();o=price_obs(price);r=compare_observation(p,p.entries[0],'price',o)
    assert r['status']==status and r['actual']==price
    assert r['activity_price']=='109' and r['origin_price']=='198'
    assert r['discounts'] and r['captured_at']==o['captured_at']
    assert '个人结算价' in r['scope_note']

@pytest.mark.parametrize('fault',['wrong_item','wrong_sku','missing_sku','duplicate','hash','endpoint','session','stale','future','inactive','arithmetic','scope','missing_price'])
def test_unsafe_or_inconsistent_common_price_is_unknown(fault):
    p=common_plan();o=price_obs();r=o['data']['price_receipt'];s=r['payload']['skus'][0]
    if fault=='wrong_item':r['query']['params']['itemId']='99999999999'
    if fault=='wrong_sku':o['data']['sku_id']='99999999999'
    if fault=='missing_sku':s['sku_id']='99999999999';rehash(o)
    if fault=='duplicate':r['payload']['skus'].append(deepcopy(s));rehash(o)
    if fault=='hash':s['price']='0'
    if fault=='endpoint':o['source_url']='https://detail.tmall.com/item.htm'
    if fault=='session':o['data'].pop('seller_session')
    if fault=='stale':r['received_at']=(datetime.now(timezone.utc)-timedelta(minutes=16)).isoformat()
    if fault=='future':r['received_at']=(datetime.now(timezone.utc)+timedelta(seconds=60)).isoformat()
    if fault=='inactive':s['discounts'][0]['active']=False;rehash(o)
    if fault=='arithmetic':s['activity_price']='110';rehash(o)
    if fault=='scope':r['payload']['can_show']=False;rehash(o)
    if fault=='missing_price':s['price']=None;rehash(o)
    assert compare_observation(p,p.entries[0],'price',o)['status']=='UNKNOWN',fault

def test_multi_quantity_and_unconfirmed_basis_and_old_plan():
    p=common_plan();p.entries[0].quantity=2
    assert compare_observation(p,p.entries[0],'price',price_obs())['status']=='UNKNOWN'
    with pytest.raises(ValueError,match='口径一致'):common_plan(seller_price_basis_confirmed=False)
    assert plan().price_source=='page' and not plan().seller_price_basis_confirmed

def test_price_snapshot_freshness_auto_end_and_export(tmp_path):
    app=create_app(tmp_path,background=False,minimum_free=0);service=app.state.service
    service.deliver_alerts=lambda:None
    frozen=service.plan(common_plan());run=service.start(frozen['id'],price_snapshot=True)
    assert run['module_scope']==['price'] and run['finish_when_collected']
    old=price_obs();old['data']['price_receipt']['received_at']=(datetime.now(timezone.utc)-timedelta(seconds=10)).isoformat()
    with pytest.raises(ValueError,match='本轮新鲜'):service.observe(run['id'],Observation(**old))
    service.observe(run['id'],Observation(**price_obs()))
    service.auto_state(run['id'],'COMPLETED');service.tick()
    done=service.store.get('run',run['id']);assert done['status']=='COMPLETED' and done['report']['counts']=={'PASS':1}
    with zipfile.ZipFile(io.BytesIO(service.package(run['id']))) as z:
        report=z.read('report.html').decode()
        for text in [LABEL,'个人结算价','79.80','活动价基数','29.20','采集时间']:assert text in report
    assert len(service.store.list('run'))==1

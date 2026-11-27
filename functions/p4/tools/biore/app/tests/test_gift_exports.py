"""Local fixtures for restricted seller export import; no merchant requests."""
import base64
import copy
import io
import zipfile
from datetime import datetime, timedelta, timezone

import pytest
from openpyxl import Workbook
from fastapi.testclient import TestClient

from biore_review.api import create_app
from biore_review.coupon_receipts import ENDPOINT as COUPONS
from biore_review.gift_exports import ENDPOINT
from biore_review.store import canonical, digest
from test_core import plan, obs
from test_collectors import pair, beat, UI


def fixture_batch(p, count=2):
    now=datetime.now(timezone.utc);ms=int(now.timestamp()*1000)
    activities=[];exports=[]
    for i in range(count):
        aid=str(150567435903+i)
        activities.append(dict(activity_id=aid,name='构造活动'+str(i),start=p.phase_start,end=p.phase_end,level=3,promotion='tmallItemFreeGift',status='EFFECTIVE'))
        book=Workbook();sheet=book.active;sheet.append(['商品ID','SKU ID','赠品']);sheet.append(['885297524864','5724392456314','1022199532604,0,1,构造赠品'])
        buffer=io.BytesIO();book.save(buffer)
        filename='单品买赠_'+aid+'_'+now.astimezone(timezone(timedelta(hours=8))).strftime('%Y%m%d%H%M')+'.xlsx'
        exports.append(dict(activity_id=aid,filename=filename,state='COMPLETED',current=1,total=1,created=ms,updated=ms,expires=ms+180000,
                            downloaded_at=now.isoformat(),content_base64=base64.b64encode(buffer.getvalue()).decode()))
    page=dict(query=dict(endpoint=ENDPOINT,method='POST',body=dict(pageSize=10,itemIdOrName='',curPage=1,queryPageValid=True,promotionName='shopFreeSendGiftPart')),
              page=1,total=count,total_pages=1 if count else 0,has_next=False,received_at=now.isoformat(),activities=activities,fields_sha256=digest(canonical(activities).encode()))
    return dict(shop_name=p.shop_name,captured_at=now.isoformat(),seller_session=dict(success=True,query=dict(endpoint=COUPONS,method='POST',body=dict(tagList=None,itemIds=[p.entries[0].item_id],curPage=1,pageSize=10)),received_at=now.isoformat()),
                pages=[page],after_pages=[copy.deepcopy(page)],exports=exports)


@pytest.fixture
def setup(tmp_path,monkeypatch):
    app=create_app(tmp_path,'testtoken',background=False,minimum_free=0)
    monkeypatch.setattr(app.state.service,'deliver_alerts',lambda:None)
    with TestClient(app) as c:
        p=plan(modules=['gift']);p.entries[0].expected_gifts=[dict(gift_id='1022199532604',gift_sku_id='0',quantity=2)]
        pid=c.post('/api/v1/plans',headers=UI,json=p.model_dump()).json()['id']
        run=c.post('/api/v1/runs',headers=UI,json={'plan_id':pid,'auto_collect':True}).json()['id']
        h=pair(c);beat(c,run,h)
        yield app,c,p,run,h


def test_two_activities_merge_and_keep_raw_exports_and_receipts(setup):
    app,c,p,run,h=setup;url=f'/api/v1/collector/{run}'
    assert c.get('/api/v1/collector/jobs',headers=h).json()[0]['plan']['modules']==['gift']
    assert c.post(url+'/auto-state',headers=h,json={'state':'COMPLETED'}).status_code==400
    r=c.post(url+'/gift-exports',headers=h,json=fixture_batch(p));assert r.status_code==200,r.text
    assert r.json()=={'imported_entries':1,'activities':2,'export_rows':2}
    saved=app.state.store.get('run',run)['observations'][0]
    assert saved['data']['gifts']==[dict(gift_id='1022199532604',gift_sku_id='0',quantity=2,title='构造赠品')]
    assert saved['collector']['scope']=='merchant'
    assert c.post(url+'/auto-state',headers=h,json={'state':'COMPLETED'}).status_code==200
    final=c.post(f'/api/v1/runs/{run}/finish',headers=UI).json()
    assert final['report']['counts']=={'PASS':1}
    archive=zipfile.ZipFile(io.BytesIO(app.state.service.package(run)))
    for sha in saved['data']['export_artifacts']+[saved['data']['receipt_artifact']]:assert 'objects/'+sha in archive.namelist()
    assert c.post(url+'/gift-exports',headers=h,json=fixture_batch(p)).status_code==400


@pytest.mark.parametrize('fault',['missing_activity','duplicate','filter','tamper','changed','stale','expired','old_created','wrong_file','wrong_rows','bad_base64','no_seller','wrong_shop','shape','unexpected_fields','broken_xlsx','malformed_activity','malformed_export'])
def test_bad_batches_never_create_complete_evidence(setup,fault):
    app,c,p,run,h=setup;b=fixture_batch(p)
    if fault=='missing_activity':b['exports'].pop()
    if fault=='duplicate':b['exports'][1]=b['exports'][0]
    if fault=='filter':b['pages'][0]['query']['body']['itemIdOrName']='885297524864'
    if fault=='tamper':b['pages'][0]['activities'][0]['name']='changed'
    if fault=='changed':
        b['after_pages'][0]['activities'][0]['name']='changed';b['after_pages'][0]['fields_sha256']=digest(canonical(b['after_pages'][0]['activities']).encode())
    if fault=='stale':b['pages'][0]['received_at']=(datetime.now(timezone.utc)-timedelta(minutes=16)).isoformat()
    if fault=='expired':b['exports'][0]['expires']=1
    if fault=='old_created':b['exports'][0]['created']-=600000
    if fault=='wrong_file':b['exports'][0]['filename']=b['exports'][1]['filename']
    if fault=='wrong_rows':b['exports'][0]['total']=2;b['exports'][0]['current']=2
    if fault=='bad_base64':b['exports'][0]['content_base64']='!!!'
    if fault=='no_seller':b['seller_session']=None
    if fault=='wrong_shop':b['shop_name']='别的店铺'
    if fault=='shape':b['pages']=[]
    if fault=='unexpected_fields':b['pages'][0]['unrelated_account']='must not store'
    if fault=='broken_xlsx':b['exports'][0]['content_base64']=base64.b64encode(b'PKbroken').decode()
    if fault=='malformed_activity':b['pages'][0]['activities'][0]=None;b['pages'][0]['fields_sha256']=digest(canonical(b['pages'][0]['activities']).encode())
    if fault=='malformed_export':b['exports'][0]['activity_id']={}
    r=c.post(f'/api/v1/collector/{run}/gift-exports',headers=h,json=b)
    assert r.status_code==400,(fault,r.text)
    assert app.state.store.get('run',run)['observations']==[]


def test_gift_partial_window_is_gap_not_summed_as_full_stage(setup):
    app,c,p,run,h=setup;b=fixture_batch(p)
    for key in ['pages','after_pages']:
        b[key][0]['activities'][0]['start']=datetime.now(timezone.utc).isoformat()
        b[key][0]['fields_sha256']=digest(canonical(b[key][0]['activities']).encode())
    # Both copies must be exactly the same query result.
    b['after_pages']=copy.deepcopy(b['pages'])
    r=c.post(f'/api/v1/collector/{run}/gift-exports',headers=h,json=b);assert r.status_code==200,r.text
    assert c.post(f'/api/v1/runs/{run}/finish',headers=UI).json()['report']['counts']=={'UNKNOWN':1}


def test_collector_cannot_bypass_gift_bytes_or_upload_general_files(setup):
    _,c,p,run,h=setup
    assert c.post('/api/v1/import',headers=h,files={'file':('fake.xlsx',b'fake')}).status_code==403
    assert c.post(f'/api/v1/collector/{run}/observations',headers=h,json=obs(module='gift')).status_code==403
    assert c.post(f'/api/v1/collector/{run}/gift-exports',headers=UI,json=fixture_batch(p)).status_code==403


def test_complete_empty_global_scope_proves_absence_without_export(setup):
    app,c,p,run,h=setup
    assert c.post(f'/api/v1/collector/{run}/gift-exports',headers=h,json=fixture_batch(p,0)).status_code==200
    assert c.post(f'/api/v1/runs/{run}/finish',headers=UI).json()['report']['counts']=={'FAIL':1}


def test_missing_sku_retains_related_sku_and_exact_export_location(setup):
    app,c,p,run,h=setup;b=fixture_batch(p,1)
    # The exported item matches, but its SKU differs from the frozen standard.
    target=p.entries[0].model_copy(deep=True)
    assert target.sku_id=='5724392456314'
    book=Workbook();sheet=book.active;sheet.append(['商品ID','SKU ID','赠品'])
    sheet.append([target.item_id,'5724392456315','1022199532604,0,1,构造赠品'])
    buffer=io.BytesIO();book.save(buffer);b['exports'][0]['content_base64']=base64.b64encode(buffer.getvalue()).decode()
    assert c.post(f'/api/v1/collector/{run}/gift-exports',headers=h,json=b).status_code==200
    saved=app.state.store.get('run',run)
    assert saved['gift_progress']=={'phase':'matching','done':1,'total':1}
    assert saved['observations'][0]['data']['related_sku_ids']==['5724392456315']
    assert saved['observations'][0]['data']['matched_rows']==[]
    assert c.post(f'/api/v1/runs/{run}/finish',headers=UI).json()['report']['counts']=={'FAIL':1}


def test_real_batch_import_exposes_intermediate_progress_while_request_is_running(tmp_path,monkeypatch):
    import time
    from concurrent.futures import ThreadPoolExecutor
    app=create_app(tmp_path,'testtoken',background=False,minimum_free=0)
    s=app.state.service
    monkeypatch.setattr(s,'deliver_alerts',lambda:None)
    p=plan(modules=['gift'],price_source='seller_common')
    first=p.entries[0]
    p.entries=[first.model_copy(update={'id':f'entry-{n}','sku_id':str(5724392456314+n)}) for n in range(30)]
    original=s.observe
    def slower(*args,**kwargs):
        result=original(*args,**kwargs);time.sleep(.02);return result
    monkeypatch.setattr(s,'observe',slower)
    with TestClient(app) as c:
        pid=c.post('/api/v1/plans',headers=UI,json=p.model_dump()).json()['id']
        rid=c.post('/api/v1/runs',headers=UI,json={'plan_id':pid,'auto_collect':True}).json()['id']
        h=pair(c);beat(c,rid,h)
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending=pool.submit(c.post,f'/api/v1/collector/{rid}/gift-exports',headers=h,json=fixture_batch(p,1))
            snapshots=[]
            while not pending.done():
                status=c.get(f'/api/v1/runs/{rid}/status',headers=UI).json()
                snapshots.append(status['progress']['received'])
            assert pending.result().status_code==200
        assert any(0<n<30 for n in snapshots),snapshots
        final=s.store.get('run',rid)
        assert final['gift_progress']=={'phase':'matching','done':30,'total':30}

from datetime import datetime, timezone
from fastapi.testclient import TestClient
import pytest
from biore_review.api import create_app
from biore_review.workspace import progress_view, BUSINESS_MODULES
from biore_review.models import MappingInput, Observation
from test_core import plan, obs
from test_templates import fixture_blob


def test_progress_counts_failed_receipts_without_claiming_success():
    p=plan(modules=BUSINESS_MODULES,stock_remaining=100,price_tolerance='10').model_dump()
    r={'id':'run','status':'RUNNING','started_at':datetime.now(timezone.utc).isoformat(),'observations':[obs(module='gift',complete=False,error='导出失败')]}
    v=progress_view(r,p)
    assert (v['total'],v['received'],v['failed'],v['percent'])==(4,1,1,25)
    r['status']='INTERRUPTED'
    assert progress_view(r,p)['percent']==25
    r['status']='RUNNING';r['observations']=[obs(module=m,event_id='receipt-'+m) for m in ['coupon','stock','price','gift']]
    assert progress_view(r,p)['percent']==100
    assert progress_view(r,p)['collection_complete'] and progress_view(r,p)['stage']=='report'
    r['status']='COMPLETED';assert progress_view(r,p)['percent']==100


def test_export_preparation_is_visible_without_inventing_sku_receipts():
    p=plan(modules=['gift']).model_dump()
    r={'status':'RUNNING','started_at':datetime.now(timezone.utc).isoformat(),'observations':[],
       'collection_progress':{'stage':'gift'},'gift_progress':{'phase':'exporting','done':1,'total':2}}
    v=progress_view(r,p)
    assert v['gift_progress']=={'phase':'exporting','done':1,'total':2}
    assert v['received']==0 and v['modules'][0]['received']==0


def test_page_and_api_responses_do_not_cache_old_ui(tmp_path):
    from biore_review import __version__
    app=create_app(tmp_path,'testtoken',background=False,minimum_free=0)
    with TestClient(app) as c:
        for path in ['/?session=new-start','/api/v1/health']:
            r=c.get(path)
            assert r.headers['Cache-Control']=='no-store, max-age=0'
            assert r.headers['X-Biore-Version']==__version__


def test_login_wait_is_durable_deduplicated_and_suspends_deadline(tmp_path):
    from datetime import timedelta
    app=create_app(tmp_path,background=False,minimum_free=0);s=app.state.service
    s.deliver_alerts=lambda:None
    p=s.plan(plan(modules=['price'],price_tolerance='10',price_source='seller_common',price_label='当前普惠券后价',seller_price_basis_confirmed=True))
    r=s.start(p['id'],auto_collect=True)
    s.auto_state(r['id'],'WAITING_LOGIN',login_tab_id=32)
    s.auto_state(r['id'],'WAITING_LOGIN',login_tab_id=32)
    assert len(s.store.list('alert'))==1
    r=s.store.get('run',r['id'])
    r['login_wait']['since']=(datetime.now(timezone.utc)-timedelta(minutes=5)).isoformat()
    r['deadline_at']=(datetime.now(timezone.utc)-timedelta(seconds=30)).isoformat()
    s.store.put('run',r['id'],r,'TEST_WAIT')
    s.tick();assert s.store.get('run',r['id'])['status']=='RUNNING'
    s.auto_state(r['id'],'RUNNING')
    r=s.store.get('run',r['id'])
    assert 'login_wait' not in r and not r['observations']
    assert datetime.fromisoformat(r['deadline_at'])>datetime.now(timezone.utc)+timedelta(minutes=4)


def test_compact_workspace_audit_paging_and_authenticated_progress(tmp_path):
    app=create_app(tmp_path,ui_token='ui-test',background=False,minimum_free=0)
    s=app.state.service;h={'Authorization':'Bearer ui-test'}
    p=s.plan(plan(modules=['price'],price_tolerance='10'))
    with TestClient(app) as c:
        r=s.start(p['id'],auto_collect=True);base='/api/v1/runs/'+r['id']
        assert c.get('/api/v1/workspace').status_code==401
        assert 'observations' not in c.get('/api/v1/workspace',headers=h).json()['runs'][0]
        assert c.post('/api/v1/collector/'+r['id']+'/progress',headers=h,json={'stage':'gift','item_id':'00000'}).status_code==400
        assert c.post('/api/v1/collector/'+r['id']+'/progress',headers=h,json={'stage':'price','item_id':p['entries'][0]['item_id']}).status_code==200
        v=c.get(base+'/status',headers=h).json();assert v['progress']['stage']=='price' and v['progress']['received']==0
        for _ in range(27):s.store.event('COLLECTOR_HEARTBEAT',{},r['id'])
        s.store.event('REPORT_OPENED',{'note':'查看具体商品'},r['id'])
        a=c.get(base+'/audit',headers=h).json();assert a['technical_count']==28
        assert all(e['action']!='COLLECTOR_HEARTBEAT' for e in a['events'])
        assert any(e['label']=='查看报告' and e['data']['note']=='查看具体商品' for e in a['events'])
        assert len(c.get(base+'/audit?technical=true',headers=h).json()['events'])==20
        assert len(c.get(base+'/audit?technical=true&page=2',headers=h).json()['events'])>0
        assert c.get(base+'/audit?q=查看具体商品',headers=h).json()['total']==1


def test_extra_product_mapping_cannot_change_source_amounts(tmp_path):
    app=create_app(tmp_path,background=False,minimum_free=0);s=app.state.service
    blob,_=fixture_blob();f=s.import_file(blob,'本期.xlsx');o=f['smart_import']['options'][0]
    def mapping(rows):
        return s.mapping(MappingInput(artifact_id=f['artifact_id'],sheet=o['sheet'],block_id=o['block_id'],start_row=o['start_row'],end_row=o['end_row'],columns=o['columns'],row_numbers=rows,confirmed=True,blank_discounts_zero=True,blank_gifts_none=True,calculation_confirmed=True),save=True)
    a,b=mapping([2]),mapping([3])
    p=plan(entries=a['entries']+b['entries'],artifact_ids=[f['artifact_id']],mapping_id=a['id'],auxiliary_mapping_ids=[b['id']],scope_adjustments={'sources':['主表','补充商品']})
    assert len(s.plan(p)['entries'])==2
    bad=p.model_copy(deep=True);bad.entries[1].target_price='0'
    with pytest.raises(ValueError,match='覆盖表格标准'):s.plan(bad)
    bad=p.model_copy(deep=True);bad.entries[1].source['row']=99
    with pytest.raises(ValueError,match='来源'):s.plan(bad)


def test_five_checks_are_full_scope_and_do_not_audit_formulas():
    from biore_review.engine import evaluate
    p=plan(modules=BUSINESS_MODULES,stock_remaining=100,price_tolerance='10')
    r=evaluate(p,[],{})
    assert r['expected']==5 and r['full_scope'] and r['excluded_modules']==[]
    assert not any(x['module']=='formula' for x in r['results'])


def test_all_receipts_finish_automatically_without_manual_finish(tmp_path):
    app=create_app(tmp_path,background=False,minimum_free=0);s=app.state.service
    p=s.plan(plan(modules=['price'],price_tolerance='10',price_source='seller_common',price_label='当前普惠券后价',seller_price_basis_confirmed=True));r=s.start(p['id'],auto_collect=True)
    s.observe(r['id'],Observation(**obs(complete=False,error='读取失败')))
    s.tick();r=s.store.get('run',r['id'])
    assert r['status']=='COMPLETED' and r['report']['counts']=={'UNKNOWN':1}

"""Seller-only local fixtures; never live merchant observations."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import pytest
from fastapi.testclient import TestClient
from biore_review.api import create_app
from biore_review.store import canonical, digest
from biore_review.coupon_receipts import ENDPOINT
from test_core import plan, obs

UI={'Authorization':'Bearer testtoken'}
EXTENSION={'Origin':'chrome-extension://'+'a'*32}

def pair(c,installation='seller-installation'):
    invitation=c.post('/api/v1/pair/code',headers=UI,json={'scope':'merchant'}).json()
    result=c.post('/api/v1/pair/redeem',headers=EXTENSION,json={'code':invitation['code'],'installation_id':installation})
    assert result.status_code==200,result.text
    return {'Authorization':'Bearer '+result.json()['token']}

def setup_run(c,modules=None,start=True):
    body=plan(modules=modules or ['coupon','stock','price'],collector_mode='seller',price_tolerance='2',stock_remaining=100,coupon_basis_confirmed=True,coupon_fields=['amount']).model_dump()
    body['entries'][0]['expected_coupons']=[{'amount':'12'}]
    frozen=c.post('/api/v1/plans',headers=UI,json=body)
    assert frozen.status_code==200,frozen.text
    if not start:return body,frozen.json()['id']
    run=c.post('/api/v1/runs',headers=UI,json={'plan_id':frozen.json()['id'],'auto_collect':True})
    assert run.status_code==200,run.text
    return body,run.json()['id']

def beat(c,run,h,installation='seller-installation'):
    return c.post(f'/api/v1/collector/{run}/heartbeat',headers=h,json={'version':'0.5.0','installation_id':installation})

def coupon_observation(body,module='coupon',sequence=1):
    coupon={'coupon_id':'123456','amount':'12','threshold':'109','claimed':10,'total':1000,'use_start':body['phase_start'],'use_end':body['phase_end'],'claim_start':body['phase_start'],'claim_end':body['phase_end']}
    o=obs(module=module,event_id='seller-coupon-'+module,sequence=sequence,source_url=ENDPOINT,data={'item_id':'885297524864','enumeration_complete':True,'total':1,'coupons':[coupon],'pages':[1],'scope_basis':'merchant_read_query_itemIds'})
    o['data']['query_receipts']=[{'query':{'endpoint':ENDPOINT,'method':'POST','body':{'tagList':None,'itemIds':['885297524864'],'curPage':1,'pageSize':10}},'page':1,'total':1,'total_pages':1,'coupon_ids':[coupon['coupon_id']],'received_at':o['captured_at'],'normalized_fields_sha256':digest(canonical([coupon]).encode())}]
    return o

@pytest.fixture
def session(tmp_path,monkeypatch):
    app=create_app(tmp_path,'testtoken',background=False,minimum_free=0)
    monkeypatch.setattr(app.state.service,'deliver_alerts',lambda:None)
    with TestClient(app) as c:yield app,c

def test_one_seller_all_modules_concurrent_idempotency_and_permissions(session):
    app,c=session;h=pair(c);body,run=setup_run(c);url=f'/api/v1/collector/{run}'
    for role in ['buyer','combined']:
        assert c.post('/api/v1/pair/code',headers=UI,json={'scope':role}).status_code==400
    assert c.get('/api/v1/collector/jobs',headers=h).json()[0]['plan']['modules']==['coupon','stock','price']
    assert c.post(url+'/observations',headers=h,json=obs()).status_code==403
    assert beat(c,run,h).status_code==200
    assert c.post(url+'/auto-state',headers=h,json={'state':'COMPLETED'}).status_code==400
    price=obs(event_id='seller-price-event');coupon=coupon_observation(body)
    with ThreadPoolExecutor(max_workers=2) as pool:
        replies=list(pool.map(lambda o:c.post(url+'/observations',headers=h,json=o),[price,coupon]))
    assert all(r.status_code==200 for r in replies),[r.text for r in replies]
    assert {r.json()['sequence'] for r in replies}=={1,2}
    assert c.post(url+'/observations',headers=h,json=price).json()['duplicate'] is True
    assert c.post(url+'/observations',headers=h,json=coupon_observation(body,'stock',3)).status_code==200
    assert c.post(url+'/auto-state',headers=h,json={'state':'COMPLETED'}).status_code==200
    assert c.post(url+'/finish',headers=h).status_code==403
    assert c.post(f'/api/v1/runs/{run}/finish',headers=UI).json()['report']['counts']=={'PASS':3}

def test_legacy_plan_readable_but_no_new_dual_account_runs(session):
    app,c=session;body=plan(collector_mode='separate').model_dump()
    assert c.post('/api/v1/plans',headers=UI,json=body).status_code==400
    body.update(id='legacy',plan_sha256='legacy-hash')
    app.state.store.put('plan','legacy',body,'TEST_LEGACY_HISTORY')
    assert any(p['id']=='legacy' for p in c.get('/api/v1/dashboard',headers=UI).json()['plans'])
    assert c.post('/api/v1/runs',headers=UI,json={'plan_id':'legacy'}).status_code==400

def test_no_takeover_and_connection_gap_survives_recovery(session):
    app,c=session;h=pair(c);_,run=setup_run(c);beat(c,run,h)
    replacement=pair(c,'replacement-installation')
    assert beat(c,run,replacement,'replacement-installation').status_code==400
    assert c.post(f'/api/v1/collector/{run}/observations',headers=replacement,json=obs()).status_code==403
    saved=app.state.store.get('run',run);saved['heartbeat_at']=(datetime.now(timezone.utc)-timedelta(minutes=3)).isoformat()
    app.state.store.put('run',run,saved,'TEST_STALE_HEARTBEAT',run);app.state.service.tick()
    assert app.state.store.get('run',run)['connection']=='LOST'
    beat(c,run,h)
    assert app.state.store.get('run',run)['connection_gaps'][0]['recovered_at']
    assert c.post(f'/api/v1/runs/{run}/finish',headers=UI).json()['report']['conclusion']=='INCOMPLETE'
    assert c.post('/api/v1/collector/disconnect',headers=h).status_code==200
    assert c.get('/api/v1/collector/status',headers=h).status_code==401

def test_query_receipts_bind_item_page_fields_and_freshness(session):
    _,c=session;h=pair(c);body,run=setup_run(c,['coupon']);beat(c,run,h)
    for kind in ['wrong_item','tampered','stale','missing']:
        o=coupon_observation(body)
        if kind=='wrong_item':o['data']['query_receipts'][0]['query']['body']['itemIds']=['99999999999']
        if kind=='tampered':o['data']['coupons'][0]['amount']='99'
        if kind=='stale':o['data']['query_receipts'][0]['received_at']=(datetime.now(timezone.utc)-timedelta(minutes=16)).isoformat()
        if kind=='missing':o['data']['query_receipts']=[]
        assert c.post(f'/api/v1/collector/{run}/observations',headers=h,json=o).status_code==400,kind
    assert c.post(f'/api/v1/collector/{run}/observations',headers=h,json=coupon_observation(body)).status_code==200

def test_on_demand_stock_only_autofinishes_and_never_schedules_another_round(session):
    app,c=session;h=pair(c);body,pid=setup_run(c,['coupon','stock','price'],start=False)
    response=c.post('/api/v1/runs',headers=UI,json={'plan_id':pid,'check_mode':'stock_snapshot'})
    assert response.status_code==200,response.text
    run=response.json()['id']
    assert response.json()['module_scope']==['stock']
    assert c.get('/api/v1/collector/jobs',headers=h).json()[0]['plan']['modules']==['stock']
    beat(c,run,h)
    assert c.post(f'/api/v1/collector/{run}/observations',headers=h,json=coupon_observation(body,'coupon')).status_code==400
    assert c.post(f'/api/v1/collector/{run}/observations',headers=h,json=coupon_observation(body,'stock')).status_code==200
    assert c.post(f'/api/v1/collector/{run}/auto-state',headers=h,json={'state':'COMPLETED'}).status_code==200
    app.state.service.tick()
    saved=app.state.store.get('run',run)
    assert saved['status']=='COMPLETED' and saved['report']['counts']=={'PASS':1}
    assert saved['report']['results'][0]['coupons'][0]['remaining']==990
    assert saved['report']['results'][0]['coupons'][0]['availability']=='SUFFICIENT'
    assert saved['report']['results'][0]['captured_at']
    for _ in range(3):app.state.service.tick()
    assert len(app.state.store.list('run'))==1
    assert not app.state.store.list('monitor')


@pytest.mark.parametrize('failure',['error','timeout'])
def test_on_demand_failure_finishes_with_unknown_not_zero_stock(session,failure):
    app,c=session;_,pid=setup_run(c,['stock'],start=False)
    run=c.post('/api/v1/runs',headers=UI,json={'plan_id':pid,'check_mode':'stock_snapshot'}).json()['id']
    if failure=='error':app.state.service.auto_state(run,'FAILED','fixture: disconnected seller')
    else:
        doc=app.state.store.get('run',run);doc['deadline_at']=(datetime.now(timezone.utc)-timedelta(seconds=1)).isoformat()
        app.state.store.put('run',run,doc,'TEST_DEADLINE')
    app.state.service.tick()
    doc=app.state.store.get('run',run)
    assert doc['status']=='COMPLETED' and doc['report']['counts']=={'UNKNOWN':1}
    assert 'coupons' not in doc['report']['results'][0]
    assert all(a['state']=='IN_REPORT' for a in app.state.store.list('alert'))


def test_continuous_monitor_is_retired_and_history_preserved(session):
    app,c=session;_,pid=setup_run(c,['stock'],start=False)
    assert c.post('/api/v1/monitor-sessions',headers=UI,json={'plan_id':pid}).status_code==410
    old={'id':'legacy-monitor','plan_id':pid,'state':'ACTIVE','last_run_id':None}
    app.state.store.put('monitor',old['id'],old,'TEST_LEGACY_MONITOR')
    app.state.service.tick()
    assert app.state.store.get('monitor',old['id'])['state']=='STOPPED'
    assert not app.state.store.list('run')
    assert any(e['action']=='MONITOR_RETIRED_FOR_ON_DEMAND' for e in app.state.store.events())
    assert c.get('/api/v1/dashboard',headers=UI).json()['monitors'][0]['id']==old['id']


def test_snapshot_requires_frozen_stock_rule(session):
    _,c=session;_,pid=setup_run(c,['coupon'],start=False)
    assert c.post('/api/v1/runs',headers=UI,json={'plan_id':pid,'check_mode':'stock_snapshot'}).status_code==400

import io
import json
import sqlite3
import zipfile
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from biore_review.api import create_app
from biore_review.engine import calculate, compare_observation, evaluate
from biore_review.models import Entry, PlanInput, Observation, MappingInput
from biore_review.importer import mapped_entries
from biore_review.store import Store, IntegrityError, now
from biore_review.workbook import FormulaEngine, CannotVerify, read_xlsx, preview


def plan(**changes):
    current=datetime.now(timezone.utc)
    values=dict(title="验收样本",shop_name="碧柔官方旗舰店",phase="现货",phase_start=(current-timedelta(hours=1)).isoformat(),price_phase_confirmed=True,
                phase_end=(current+timedelta(hours=1)).isoformat(),modules=["calculation"],buyer_scene="固定测试账号、非会员",
                confirmed=True,entries=[dict(id="row1",item_id="885297524864",sku_id="5724392456314",activity_price="109",target_price="79.8",calculation_confirmed=True,
                discounts=[dict(name="官方立减",kind="percent",value="15",digits=0,rounding="up"),dict(name="商品券",kind="fixed",value="12"),dict(name="单品立减",kind="fixed",value="0.2")])])
    values.update(changes)
    return PlanInput.model_validate(values)


def book(cells):
    return {"sheets":[{"name":"现货","cells":cells,"merges":[],"hidden":False}]}


def obs(module="price",**changes):
    d=dict(event_id="event00001",sequence=1,entry_id="row1",module=module,captured_at=now(),source_url="https://detail.tmall.com/item.htm?id=885297524864&skuId=5724392456314",shop_name="碧柔官方旗舰店",complete=True,
           data=dict(item_id="885297524864",sku_id="5724392456314",sku_selected=True,quantity=1,label="店铺优惠后",buyer_scene="固定测试账号、非会员",operator_scene_confirmed=True,price="79.8",phase_confirmed=True))
    d.update(changes)
    if module=="price" and d.get("complete") and not d.get("error"):
        from biore_review.coupon_receipts import ENDPOINT
        d['data'].setdefault('account_mode','seller')
        d['data'].setdefault('seller_session',{'success':True,'query':{'endpoint':ENDPOINT,'method':'POST','body':{'tagList':None,'itemIds':[d['data'].get('item_id')],'curPage':1,'pageSize':10}},'received_at':d['captured_at']})
    return d


def test_independent_three_discounts_and_rounding():
    p=plan()
    r=calculate(p.entries[0])
    assert r["status"]=="PASS" and Decimal(r["actual"])==Decimal("79.8")
    assert r["trace"][0]["deduct"]=="17"
    p.entries[0].target_price="79.9"
    assert calculate(p.entries[0])["status"]=="FAIL"
    p.entries[0].calculation_confirmed=False
    assert calculate(p.entries[0])["status"]=="UNKNOWN"


@pytest.mark.parametrize("value",["", "abc", "NaN", "Infinity", "-1"])
def test_invalid_explicit_threshold_is_validation_error(value):
    with pytest.raises(ValueError):
        plan(modules=["price"],price_tolerance=value)


def test_automatic_collection_requires_coverage_and_does_not_claim_pass(tmp_path):
    app=create_app(tmp_path,background=False,minimum_free=0)
    service=app.state.service
    p=service.plan(plan(modules=["price"],price_tolerance="2"))
    run=service.start(p["id"],auto_collect=True)
    assert run["auto_collection"]=="QUEUED"
    service.auto_state(run["id"],"RUNNING")
    with pytest.raises(ValueError,match="未提交"):
        service.auto_state(run["id"],"COMPLETED")
    service.observe(run["id"],Observation(**obs(complete=False,error="页面无目标价格标签")))
    service.auto_state(run["id"],"COMPLETED")
    finished=service.finish(run["id"])
    assert finished["report"]["conclusion"]=="INCOMPLETE"
    assert finished["report"]["counts"]=={"UNKNOWN":1}


def test_formula_ast_and_lazy_if():
    b=book({"A1":{"type":"n","value":"109"},"B1":{"type":"n","value":"17","formula":"=IF(A1>100,ROUNDUP(A1*15%,0),ROUNDUP(A1*15%,1))"},
            "C1":{"type":"n","value":"79.8","formula":"=A1-B1-12-0.2"},"D1":{"type":"n","value":"1","formula":"=IF(TRUE,1,[3]Sheet1!A1)"}})
    e=FormulaEngine(b)
    assert e.cell("现货","B1")==17
    assert e.cell("现货","C1")==Decimal("79.8")
    assert e.cell("现货","D1")==1


@pytest.mark.parametrize("expression",["=VLOOKUP(A1,[3]Sheet!A:I,9,0)","=A1",'=WEBSERVICE("https://example.com")',"=1/0"])
def test_formula_unknown_does_not_use_cached_success(expression):
    e=FormulaEngine(book({"A1":{"type":"n","value":"79.8","formula":expression}}))
    with pytest.raises(CannotVerify):e.cell("现货","A1")


@pytest.mark.parametrize("price,status",[("77.8","PASS"),("81.8","PASS"),("81.81","FAIL"),("77.79","FAIL")])
def test_price_threshold_boundaries(price,status):
    p=plan(modules=["price"],price_tolerance="2")
    o=obs();o["data"]["price"]=price
    assert compare_observation(p,p.entries[0],"price",o)["status"]==status


@pytest.mark.parametrize("price,status",[("69.8","PASS"),("89.8","PASS"),("69.79","FAIL"),("89.81","FAIL")])
def test_business_confirmed_ten_yuan_threshold_boundaries(price,status):
    p=plan(modules=["price"],price_tolerance="10")
    o=obs();o['data']['price']=price
    assert compare_observation(p,p.entries[0],"price",o)['status']==status


@pytest.mark.parametrize("remaining,status",[(101,"PASS"),(100,"FAIL"),(0,"FAIL")])
def test_business_confirmed_hundred_coupon_boundary(remaining,status):
    p=plan(modules=['stock'],stock_remaining=100)
    coupon={'coupon_id':'test-stock','amount':'12','threshold':'109','total':1000,'claimed':1000-remaining,
            'use_start':p.phase_start,'use_end':p.phase_end,'claim_start':p.phase_start,'claim_end':p.phase_end}
    o=obs(module='stock',data={'item_id':'885297524864','total':1,'enumeration_complete':True,'coupons':[coupon]})
    r=compare_observation(p,p.entries[0],'stock',o)
    assert r['status']==status
    assert '已领券' in r['reason']
    assert r['coupons'][0]['availability']==('EXHAUSTED' if remaining==0 else 'LOW' if remaining<=100 else 'SUFFICIENT')
    assert r['coupons'][0]['claimed']==1000-remaining
    assert r['captured_at']==o['captured_at']


@pytest.mark.parametrize("kind,label",[("merchant_estimate","店铺优惠后"),("observed_page","1件预估价（公域）"),("list_price","优惠前")])
def test_merchant_estimate_or_list_price_is_never_actual_price(kind,label):
    p=plan(modules=["price"],price_tolerance="2",price_label=label)
    o=obs();o["data"].update(price_kind=kind,label=label)
    assert compare_observation(p,p.entries[0],"price",o)["status"]=="UNKNOWN"


@pytest.mark.parametrize("bad",["missing","buyer","wrong_item","stale"])
def test_seller_pairing_alone_cannot_prove_current_price_session(bad):
    p=plan(modules=["price"],price_tolerance="2")
    o=obs()
    if bad=="missing":o['data'].pop('seller_session')
    if bad=="buyer":o['data']['account_mode']='buyer'
    if bad=="wrong_item":o['data']['seller_session']['query']['body']['itemIds']=['9999999999']
    if bad=="stale":o['data']['seller_session']['received_at']=(datetime.now(timezone.utc)-timedelta(minutes=16)).isoformat()
    assert compare_observation(p,p.entries[0],"price",o)["status"]=="UNKNOWN"


@pytest.mark.parametrize("bad",[{"sku_selected":False},{"is_range":True},{"phase_confirmed":False},{"sku_id":"5724392456315"},{"quantity":2}])
def test_invalid_price_context_never_passes(bad):
    p=plan(modules=["price"],price_tolerance="2")
    o=obs();o["data"].update(bad)
    assert compare_observation(p,p.entries[0],"price",o)["status"]=="UNKNOWN"


def test_missing_observation_and_subset_are_explicit():
    p=plan(modules=["calculation","price"],price_tolerance="2")
    r=evaluate(p,[],{})
    assert r["conclusion"]=="INCOMPLETE" and r["expected"]==2 and r["checked"]==1
    assert "gift" in r["excluded_modules"] and not r["full_scope"]


def test_coupon_duplicates_and_incomplete_pages():
    p=plan(modules=["coupon"],coupon_basis_confirmed=True,coupon_fields=["amount","threshold"])
    p.entries[0].expected_coupons=[{"amount":"29","threshold":"109"}]
    window={"use_start":p.phase_start,"use_end":p.phase_end}
    o=obs(module="coupon",data={"item_id":"885297524864","total":1,"enumeration_complete":True,"coupons":[{"coupon_id":"12345","amount":"29","threshold":"109",**window}]})
    assert compare_observation(p,p.entries[0],"coupon",o)["status"]=="PASS"
    o["data"]["coupons"]*=2;o["data"]["total"]=2
    assert compare_observation(p,p.entries[0],"coupon",o)["status"]=="UNKNOWN"
    o["data"]["coupons"][1]={"coupon_id":"67890","amount":"40","threshold":"99",**window}
    assert compare_observation(p,p.entries[0],"coupon",o)["status"]=="FAIL"
    o["data"]["enumeration_complete"]=False
    assert compare_observation(p,p.entries[0],"coupon",o)["status"]=="UNKNOWN"


def test_equal_coupon_alternatives_follow_amount_only_standard():
    p=plan(modules=['coupon'],coupon_basis_confirmed=True,coupon_fields=['amount'])
    p.entries[0].expected_coupons=[{'amount':'22'}]
    coupons=[{'coupon_id':x,'amount':'22','threshold':'109','use_start':p.phase_start,'use_end':p.phase_end} for x in ['first','second']]
    o=obs(module='coupon',data={'item_id':'885297524864','total':2,'enumeration_complete':True,'coupons':coupons})
    assert compare_observation(p,p.entries[0],'coupon',o)['status']=='PASS'
    p.entries[0].expected_coupons[0]['coupon_id']='first'
    assert compare_observation(p,p.entries[0],'coupon',o)['status']=='FAIL'


def test_retired_equivalent_coupon_does_not_mask_current_availability():
    p=plan(modules=['stock'],stock_remaining=100)
    p.entries[0].expected_coupons=[{'amount':'22'}]
    common={'amount':'22','threshold':'109','total':10000,'claimed':200,'use_start':p.phase_start,'use_end':p.phase_end,'claim_start':p.phase_start,'claim_end':p.phase_end}
    coupons=[dict(common,coupon_id='active',status='领取中'),dict(common,coupon_id='retired',status='已结束'),dict(common,coupon_id='ineligible',amount='100',threshold='999',claimed=10000)]
    o=obs(module='stock',data={'item_id':'885297524864','total':3,'enumeration_complete':True,'coupons':coupons})
    r=compare_observation(p,p.entries[0],'stock',o)
    assert r['status']=='PASS' and r['retired_equivalent_excluded']==['retired']
    p.entries[0].expected_coupons[0]['coupon_id']='retired'
    assert compare_observation(p,p.entries[0],'stock',o)['status']=='FAIL'
    p.entries[0].expected_coupons=[{'amount':'22'}]
    coupons[0]['claimed']=10000
    assert compare_observation(p,p.entries[0],'stock',o)['status']=='FAIL'
    coupons[0]['claimed']=200
    p.entries[0].expected_coupons=[{'amount':'22'},{'amount':'24'}]
    coupons.append(dict(common,coupon_id='other-offer',amount='24',status='已结束'))
    o['data']['total']=4
    assert compare_observation(p,p.entries[0],'stock',o)['status']=='FAIL'


def test_coupon_filters_historical_and_ineligible_stronger_coupon():
    p=plan(modules=["coupon"],coupon_basis_confirmed=True,coupon_fields=["amount","threshold"])
    p.entries[0].expected_coupons=[{"amount":"29","threshold":"109"}]
    old_start=(datetime.fromisoformat(p.phase_start)-timedelta(days=10)).isoformat()
    old_end=(datetime.fromisoformat(p.phase_start)-timedelta(days=1)).isoformat()
    coupons=[{"coupon_id":"current","amount":"29","threshold":"109","use_start":p.phase_start,"use_end":p.phase_end},
             {"coupon_id":"double","amount":"58","threshold":"218","use_start":p.phase_start,"use_end":p.phase_end},
             {"coupon_id":"old","amount":"15","threshold":"109","use_start":old_start,"use_end":old_end}]
    o=obs(module="coupon",data={"item_id":"885297524864","total":3,"enumeration_complete":True,"coupons":coupons})
    result=compare_observation(p,p.entries[0],"coupon",o)
    assert result["status"]=="PASS" and result["historical_excluded"]==1
    coupons[0]["status"]="已结束"
    assert compare_observation(p,p.entries[0],"coupon",o)["status"]=="FAIL"


def test_price_requires_confirmed_phase_even_with_matching_amount():
    p=plan(modules=["price"],price_tolerance="2",price_phase_confirmed=False)
    assert compare_observation(p,p.entries[0],"price",obs())["status"]=="UNKNOWN"


def test_store_immutability_entity_tamper_and_backup(tmp_path):
    s=Store(tmp_path,minimum_free=0)
    s.put("sample","a",{"amount":"79.8"},"CONFIRMED")
    with pytest.raises(sqlite3.IntegrityError):s.db.execute("DELETE FROM events")
    assert s.verify()["events"]==1
    sha=s.object(b"evidence","test.txt")
    backup=s.backup()
    assert (tmp_path/"backups"/backup/"objects"/sha).read_bytes()==b"evidence"
    s.db.execute("UPDATE entities SET document='{}' WHERE kind='sample'")
    with pytest.raises(IntegrityError):s.verify()
    s.db.close()


def test_api_idempotency_sequence_and_audit_atomicity(tmp_path,monkeypatch):
    app=create_app(tmp_path,"testtoken",background=False,minimum_free=0)
    with TestClient(app) as c:
        h={"Authorization":"Bearer testtoken"}
        p=c.post("/api/v1/plans",headers=h,json=plan(modules=["price"],price_tolerance="2").model_dump()).json()
        r=c.post("/api/v1/runs",headers=h,json={"plan_id":p["id"]}).json()
        url=f"/api/v1/collector/{r['id']}/observations"
        observation=obs()
        assert c.post(url,headers=h,json=observation).status_code==200
        assert c.post(url,headers=h,json=observation).status_code==200
        run=app.state.store.get("run",r["id"])
        assert len(run["observations"])==1
        original=app.state.store._event
        def fail(action,*args,**kwargs):
            if action=="RUN_FINISHED":raise OSError("injected journal disk failure")
            return original(action,*args,**kwargs)
        with monkeypatch.context() as patch:
            patch.setattr(app.state.store,"_event",fail)
            assert c.post(f"/api/v1/runs/{r['id']}/finish",headers=h).status_code==503
        assert app.state.store.get("run",r["id"])["report"] is None
        assert app.state.store.get("run",r["id"])["status"]=="RUNNING"
        assert c.post(f"/api/v1/runs/{r['id']}/finish",headers=h).json()["report"]["conclusion"]=="PASS"
        evidence=c.get(f"/api/v1/runs/{r['id']}/evidence-package",headers=h)
        assert "manifest.json" in zipfile.ZipFile(io.BytesIO(evidence.content)).namelist()


def test_reconnected_collector_keeps_gap_and_cannot_pass(tmp_path, monkeypatch):
    app=create_app(tmp_path,"testtoken",background=False,minimum_free=0)
    with TestClient(app):
        service=app.state.service
        p=service.plan(plan())
        run=service.start(p["id"])
        service.heartbeat(run["id"],"0.1.0","installation-one")
        stale=app.state.store.get("run",run["id"])
        stale["heartbeat_at"]=(datetime.now(timezone.utc)-timedelta(minutes=3)).isoformat()
        app.state.store.put("run",run["id"],stale,"TEST_OLD_HEARTBEAT",run["id"])
        monkeypatch.setattr(service,"deliver_alerts",lambda:None)
        service.tick()
        assert app.state.store.get("run",run["id"])["connection"]=="LOST"
        service.heartbeat(run["id"],"0.1.0","installation-one")
        completed=service.finish(run["id"])
        assert completed["connection"]=="CONNECTED"
        assert completed["report"]["conclusion"]=="INCOMPLETE"
        assert completed["report"]["connection_gap"] is True
        assert completed["connection_gaps"][0]["recovered_at"]
        assert any(a["run_id"]==run["id"] for a in app.state.store.list("alert"))


def test_security_and_pairing(tmp_path):
    app=create_app(tmp_path,"testtoken",background=False,minimum_free=0)
    with TestClient(app) as c:
        assert c.get("/api/v1/dashboard").status_code==401
        assert c.get("/api/v1/dashboard",headers={"Authorization":"Bearer testtoken","Origin":"https://evil.example"}).status_code==403
        h={"Authorization":"Bearer testtoken"}
        code=c.post("/api/v1/pair/code",headers=h).json()["code"]
        origin="chrome-extension://"+"a"*32
        token=c.post("/api/v1/pair/redeem",headers={"Origin":origin},json={"code":code,"installation_id":"security-test-installation"}).json()["token"]
        assert c.post("/api/v1/pair/redeem",headers={"Origin":origin},json={"code":code}).status_code==403
        assert c.get("/api/v1/dashboard",headers={"Origin":origin,"Authorization":"Bearer "+token}).status_code==403
        collector={"Authorization":"Bearer "+token}
        assert c.get("/api/v1/collector/jobs",headers=collector).status_code==200
        assert c.get("/api/v1/dashboard",headers=collector).status_code==403
        assert c.get("/api/v1/collector/jobs",headers={**collector,"Origin":"chrome-extension://"+"b"*32}).status_code==401
        assert c.delete("/api/v1/runs/anything",headers=h).status_code==405
        c.post("/api/v1/pair/revoke",headers=h)
        assert c.get("/api/v1/collector/jobs",headers=collector).status_code==401


def test_real_workbooks_and_bad_dimension():
    root=Path(__file__).resolve().parents[2]
    for filename in ["碧柔机制- 9.1-9.13.xlsx","碧柔机制- 10&11月最终版.xlsx"]:
        if not (root/filename).exists():pytest.skip("real files not distributed")
        b=read_xlsx((root/filename).read_bytes())
        assert sum(len(s["cells"]) for s in b["sheets"])<100000
        assert preview(b)["sheets"]
    export=root/"_research"/"单品买赠_150567435903_202610201322.xlsx"
    if export.exists():
        from biore_review.importer import official_gift_rows
        assert len(official_gift_rows(read_xlsx(export.read_bytes())))==46


def test_coupon_time_mapping_explicit_shanghai_timezone():
    from openpyxl.utils.datetime import to_excel
    serial=to_excel(datetime(2026,10,20,20,0,0))
    b=book({"A2":{"type":"n","value":"885297524864"},"B2":{"type":"n","value":"29"},
            "C2":{"type":"n","value":"109"},"D2":{"type":"n","value":str(serial)}})
    mapping=MappingInput(artifact_id="a"*64,sheet="现货",start_row=2,end_row=2,
                         columns={"item_id":"A","coupon_discount":"B","threshold":"C","use_start":"D"},confirmed=True)
    rows=mapped_entries(b,mapping)["entries"]
    assert rows[0]["expected_coupons"][0]["use_start"]=="2026-10-20T20:00:00+08:00"


def test_real_double_eleven_single_sku_calculation_and_gift_alias():
    source=Path(__file__).resolve().parents[2]/"碧柔机制- 10&11月最终版.xlsx"
    if not source.exists(): pytest.skip("真实样本未分发")
    b=read_xlsx(source.read_bytes())
    sheet=next(s for s in b["sheets"] if "10.13-10.20" in s["name"])
    gift_name=sheet["cells"]["AI25"]["value"]
    mapping=MappingInput(artifact_id="b"*64,sheet=sheet["name"],start_row=25,end_row=25,
        columns={"item_id":"I","sku_id":"J","activity_price":"T","official_discount":"U",
                 "item_discount":"V","coupon_discount":"X","target_price":"AA","gift":"AI"},
        blank_discounts_zero=True,calculation_confirmed=True,
        gift_aliases={gift_name:[{"gift_id":"1022199532604","gift_sku_id":"0","quantity":1}]},confirmed=True)
    row=mapped_entries(b,mapping)["entries"][0]
    assert row["item_id"]=="885297524864" and row["sku_id"]=="5724392456314"
    assert row["expected_gifts"][0]["gift_id"]=="1022199532604"
    assert calculate(Entry.model_validate(row))["status"]=="PASS"


def test_api_real_files_one_sku_review_flow(tmp_path):
    root=Path(__file__).resolve().parents[2]
    source=root/"碧柔机制- 10&11月最终版.xlsx"
    gift=root/"_research"/"单品买赠_150567435903_202610201322.xlsx"
    if not source.exists() or not gift.exists(): pytest.skip("真实样本未分发")
    app=create_app(tmp_path,"testtoken",background=False,minimum_free=0)
    with TestClient(app) as c:
        h={"Authorization":"Bearer testtoken"}
        imported=c.post('/api/v1/import',headers=h,files={'file':(source.name,source.read_bytes())})
        assert imported.status_code==200
        artifact=imported.json()['artifact_id']
        sheet=next(s['name'] for s in imported.json()['sheets'] if '10.13-10.20' in s['name'])
        gift_name=app.state.service.book(artifact)['sheets'][next(i for i,s in enumerate(app.state.service.book(artifact)['sheets']) if s['name']==sheet)]['cells']['AI25']['value']
        mapping=dict(artifact_id=artifact,sheet=sheet,start_row=25,end_row=25,
            columns={'item_id':'I','sku_id':'J','activity_price':'T','official_discount':'U',
                     'item_discount':'V','coupon_discount':'X','target_price':'AA','gift':'AI'},
            blank_discounts_zero=True,calculation_confirmed=True,confirmed=True,
            gift_aliases={gift_name:[{'gift_id':'1022199532604','gift_sku_id':'0','quantity':1}]})
        saved=c.post('/api/v1/mappings',headers=h,json=mapping)
        assert saved.status_code==200
        p=plan(modules=['calculation','gift'],entries=saved.json()['entries'],artifact_ids=[artifact],mapping_id=saved.json()['id'])
        created=c.post('/api/v1/plans',headers=h,json=p.model_dump())
        assert created.status_code==200
        run=c.post('/api/v1/runs',headers=h,json={'plan_id':created.json()['id']}).json()
        gift_artifact=c.post('/api/v1/import',headers=h,files={'file':(gift.name,gift.read_bytes())}).json()['artifact_id']
        current=datetime.now(timezone.utc)
        payload={
            'artifact_id':gift_artifact,'activity_start':(current-timedelta(days=1)).isoformat(),
            'activity_end':(current+timedelta(days=1)).isoformat(),
            'exported_at':current.isoformat(),'confirmed_shop':'碧柔官方旗舰店','scope_confirmed':True}
        assert c.post(f"/api/v1/runs/{run['id']}/gift-export",headers=h,json=payload).status_code==400
        payload['exported_at']='2026-10-20T13:22:00+08:00'
        uploaded=c.post(f"/api/v1/runs/{run['id']}/gift-export",headers=h,json=payload)
        assert uploaded.status_code==200 and uploaded.json()['imported_rows']==46
        finished=c.post(f"/api/v1/runs/{run['id']}/finish",headers=h).json()
        assert finished['report']['conclusion']=='INCOMPLETE'
        assert finished['report']['expected']==2
        assert finished['report']['counts']=={'PASS':1,'UNKNOWN':1}
        package=c.get(f"/api/v1/runs/{run['id']}/evidence-package",headers=h)
        archive=zipfile.ZipFile(io.BytesIO(package.content))
        assert f'objects/{artifact}' in archive.namelist() and f'objects/{gift_artifact}' in archive.namelist()

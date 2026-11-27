import copy
from datetime import datetime,timezone
import pytest
from biore_review.oms_gifts import validate_oms,entry_rules,CODE,SHOP
from biore_review.store import canonical,digest
from biore_review.engine import compare_observation
from test_core import plan,obs

def fixture(p):
    at=datetime.now(timezone.utc).isoformat()
    def receipt(endpoint,body,data):return {'query':{'endpoint':endpoint,'body':body},'data':data,'received_at':at,'fields_sha256':digest(canonical(data).encode()),'shop_code':CODE,'shop_name':SHOP}
    activity={'id':'6ad968a7f0474d5a56c7717e','spDocNo':'PM261020132176','shopCode':CODE,'shopName':SHOP,'status':'7','spName':'构造满赠','orderType':'2','spApply':'2','spInfoTimeSlotList':[{'tsStartTime':p.phase_start[:19].replace('T',' '),'tsEndTime':p.phase_end[:19].replace('T',' ')}]}
    # Preserve the actual instants in explicit OMS UTC+8 wall time.
    from datetime import timedelta
    for key,source in [('tsStartTime',p.phase_start),('tsEndTime',p.phase_end)]:activity['spInfoTimeSlotList'][0][key]=datetime.fromisoformat(source).astimezone(timezone(timedelta(hours=8))).strftime('%Y-%m-%d %H:%M:%S')
    body={'params':{'spInfoOrderExtList':[{'specialType':None}],'_submitted':True,'_submitting':False},'page':{'size':20,'start':0,'skip':0},'httpOptions':{'responseType':'json'},'_cache':False,'_loading':False,'_noEmitOnError':False,'sorts':[{'field':'createTime','type':'desc'}]}
    page=receipt('searchSpInfoList',body,{'page':0,'total':1,'activities':[activity]})
    detail={**activity,'spRuleList':[{'id':'rule1','rulePrice':99,'spRuleDetailList':[{'rdSkuType':'4'}],'spGiftList':[{'once':1,'giftApply':'1','spGiftSkuList':[{'skuCode':'BR0001','skuName':'构造赠品'}]}]}]}
    d=receipt('searchSingleSpInfo',{'spDocNo':activity['spDocNo'],'shopCode':CODE,'id':activity['id']},detail)
    return {'scope':'oms_tail_readonly_v1','pages':[page],'after_pages':[copy.deepcopy(page)],'details':[d],'after_details':[copy.deepcopy(d)]}

def test_full_receipts_keep_unknown_conditions_separate():
    p=plan(modules=['gift'],gift_channel_mode='dual_separate')
    b=fixture(p);a=validate_oms(b,p,{'started_at':datetime.now(timezone.utc).isoformat()})
    channel=entry_rules(a,p.entries[0]);assert channel['state']=='READ_COMPLETE' and len(channel['activities'])==1
    o=obs(module='gift',data={'item_id':p.entries[0].item_id,'sku_id':p.entries[0].sku_id,'oms':channel})
    r=compare_observation(p,p.entries[0],'gift',o)
    assert r['status']=='UNKNOWN' and 'OMS' in r['reason'] and 'channels' in r
    o['complete']=False;o['error']='关联赠品活动仅覆盖部分阶段'
    partial=compare_observation(p,p.entries[0],'gift',o)
    assert partial['status']=='UNKNOWN' and partial['channels']['oms']['activities']
    assert partial['channels']['qianniu']['status']=='UNKNOWN'

@pytest.mark.parametrize('fault',['hash','filter','missing','wrong_shop','details_changed'])
def test_bad_receipts_cannot_prove_complete(fault):
    p=plan(modules=['gift']);b=fixture(p)
    if fault=='hash':b['details'][0]['fields_sha256']='bad'
    if fault=='filter':b['pages'][0]['query']['body']['params']['spName']='filter'
    if fault=='missing':b['details']=[]
    if fault=='wrong_shop':b['pages'][0]['shop_code']='OTHER'
    if fault=='details_changed':
        b['after_details'][0]['data']['status']='9';b['after_details'][0]['fields_sha256']=digest(canonical(b['after_details'][0]['data']).encode())
    with pytest.raises(ValueError):validate_oms(b,p,{'started_at':datetime.now(timezone.utc).isoformat()})

def test_dual_plan_cannot_pass_without_oms_but_legacy_stays_single():
    p=plan(modules=['gift'],gift_channel_mode='dual_separate');r=compare_observation(p,p.entries[0],'gift',obs(module='gift'))
    assert r['status']=='UNKNOWN' and 'OMS' in r['reason']
    assert plan(modules=['gift']).gift_channel_mode=='qianniu_only'

def test_combined_import_stores_both_sources_but_does_not_sum(tmp_path,monkeypatch):
    from fastapi.testclient import TestClient
    from biore_review.api import create_app
    from test_gift_exports import fixture_batch
    from test_collectors import UI,pair,beat
    app=create_app(tmp_path,'testtoken',background=False,minimum_free=0)
    monkeypatch.setattr(app.state.service,'deliver_alerts',lambda:None)
    p=plan(modules=['gift'],gift_channel_mode='dual_separate')
    p.entries[0].expected_gift_names=[{'name':'构造赠品','quantity':1}]
    with TestClient(app) as c:
        pid=c.post('/api/v1/plans',headers=UI,json=p.model_dump()).json()['id']
        rid=c.post('/api/v1/runs',headers=UI,json={'plan_id':pid,'auto_collect':True}).json()['id']
        h=pair(c);beat(c,rid,h)
        b=fixture_batch(p,1)
        assert c.post(f'/api/v1/collector/{rid}/gift-exports',headers=h,json=b).status_code==400
        assert app.state.store.get('run',rid)['observations']==[]
        b['oms']=fixture(p)
        response=c.post(f'/api/v1/collector/{rid}/gift-exports',headers=h,json=b)
        assert response.status_code==200,response.text
        saved=app.state.store.get('run',rid)['observations'][0]
        assert len(saved['data']['gifts'])==1 and saved['data']['oms']['activities']
        oms_id=saved['data']['oms_receipt_artifact']
        assert oms_id in saved['data']['export_artifacts']
        final=c.post(f'/api/v1/runs/{rid}/finish',headers=UI).json()['report']['results'][0]
        assert final['status']=='UNKNOWN' and final['channels']['qianniu']['status']=='PASS'
        assert final['channels']['oms']['activities'][0]['rules'][0]['gifts'][0]['code']=='BR0001'
        import io,zipfile
        archive=zipfile.ZipFile(io.BytesIO(app.state.service.package(rid)))
        assert 'objects/'+oms_id in archive.namelist()
        assert 'OMS候选活动' in archive.read('report.html').decode()

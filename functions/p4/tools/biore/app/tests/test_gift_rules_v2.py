import copy
from datetime import datetime,timezone,timedelta

import pytest

from biore_review.models import PlanInput
from biore_review.gift_standards import extract_standards
from biore_review.gift_rules import compare_rule
from biore_review.engine import compare_observation,evaluate
from test_core import plan,obs


def activity(p,**change):
    a={'activity_id':'activity','activity_code':'PM_NEW_PERIOD','name':'名称不能代替规则详情','status':'7','member_switch':'0','buyer_memo':'',
       'time_windows':[{'isPresell':False,'tsStartTime':datetime.fromisoformat(p.phase_start).astimezone(timezone(timedelta(hours=8))).strftime('%Y-%m-%d %H:%M:%S'),
                        'tsEndTime':datetime.fromisoformat(p.phase_end).astimezone(timezone(timedelta(hours=8))).strftime('%Y-%m-%d %H:%M:%S')}],
       'rules':[{'rule_id':'rule','threshold':99,'scope':[{'rdSkuType':'4'}],'gifts':[{'title':'新赠品','quantity_per_order':2,'alternatives':1}]}]}
    a.update(change);return a


def standard(p,**change):
    s={'id':'standard','gifts':[{'name':'新赠品','quantity':None}],'kind':'threshold','threshold':'99','memo':None,'member':None,'order_type':'standard',
       'start':p.phase_start,'end':p.phase_end,'issues':[],'source':[{'artifact_id':'a','sheet':'新活动赠品','cell':'G7','raw':'满99元赠新赠品'}]}
    s.update(change);return s


def receipt(p,gifts=None,**change):
    entry=p.entries[0]
    data={'item_id':entry.item_id,'sku_id':entry.sku_id,'gifts':gifts if gifts is not None else [{'gift_id':'123456','title':'固定礼物','quantity':3}],
          'activity_type':'item_sku_gift','scope_complete':True,'activity_start':p.phase_start,'activity_end':p.phase_end,
          'scope_basis':'seller_global_activity_exports_v1','oms':{'state':'READ_COMPLETE','activities':[activity(p)]}}
    data.update(change)
    return obs(module='gift',data=data,provenance='official_export')


def fixed_plan(**change):
    p=plan(modules=['gift'],gift_channel_mode='rules_separate_v2',**change)
    p.entries[0].expected_gift_names=[{'name':'固定礼物','quantity':None}]
    return p


def test_unrelated_conditional_gifts_do_not_erase_fixed_pass_or_require_counts():
    p=fixed_plan();o=receipt(p)
    r=compare_observation(p,p.entries[0],'gift',o)
    assert r['status']=='PASS' and r['reason_code']=='FIXED_MATCHED'
    full=evaluate(p,[o],{},gift_configuration={'state':'READ_COMPLETE','captured_at':o['captured_at'],'activities':[activity(p)]})
    assert full['results'][0]['status']=='PASS'
    assert full['gift_rule_results'][0]['status']=='UNKNOWN'
    assert '标准' in full['gift_rule_results'][0]['reason']


def test_missing_sku_and_missing_configuration_have_different_actionable_causes():
    p=fixed_plan();o=receipt(p,gifts=[])
    r=compare_observation(p,p.entries[0],'gift',o)
    assert r['reason_code']=='FIXED_NOT_FOUND' and r['status']=='UNKNOWN'
    p.entries[0].sku_id=None;p.entries[0].source={'cells':{'sku_id':'Q157'}}
    r=compare_observation(p,p.entries[0],'gift',o)
    assert r['reason_code']=='SKU_MISSING' and 'Q157' in r['reason']


def test_fixed_name_or_explicit_quantity_difference_is_not_called_missing_source():
    p=fixed_plan();p.entries[0].expected_gift_names[0]['quantity']=2
    r=compare_observation(p,p.entries[0],'gift',receipt(p))
    assert r['status']=='FAIL' and r['reason_code']=='FIXED_DIFFERENCE' and '数量' in r['reason']


def test_oms_direct_sku_can_prove_fixed_gift_but_threshold_rule_cannot():
    p=fixed_plan();a=activity(p)
    rule=a['rules'][0];rule['threshold']=0;rule['scope']=[{'rdSkuType':'7','skuList':[{'pfSkuId':p.entries[0].sku_id}]}]
    rule['gifts'][0]['title']='固定礼物'
    o=receipt(p,gifts=[],oms={'state':'READ_COMPLETE','activities':[a]})
    assert compare_observation(p,p.entries[0],'gift',o)['reason_code']=='FIXED_MATCHED_OMS'
    rule['threshold']=99
    assert compare_observation(p,p.entries[0],'gift',o)['status']=='UNKNOWN'
    rule['threshold']=0;a['status']='9'
    assert compare_observation(p,p.entries[0],'gift',o)['status']=='UNKNOWN'


def test_conditional_configuration_can_pass_without_a_customer_order():
    p=fixed_plan();s=standard(p);a=activity(p)
    assert compare_rule(s,[a],datetime.now(timezone.utc))['status']=='PASS'
    s['gifts'][0]['quantity']=2
    assert compare_rule(s,[a],datetime.now(timezone.utc))['status']=='PASS'
    s['gifts'][0]['quantity']=1
    r=compare_rule(s,[a],datetime.now(timezone.utc))
    assert r['status']=='FAIL' and '每单数量' in r['reason']


def test_current_activity_still_reports_a_late_start_instead_of_claiming_whole_period():
    p=fixed_plan();s=standard(p);a=activity(p)
    a['time_windows'][0]['tsStartTime']=datetime.now(timezone(timedelta(hours=8))).strftime('%Y-%m-%d %H:%M:%S')
    r=compare_rule(s,[a],datetime.now(timezone.utc))
    assert r['status']=='FAIL' and '活动时间覆盖标准区间' in r['reason']


def test_empty_fixed_standard_is_not_passed_when_oms_has_a_direct_sku_gift():
    p=fixed_plan();p.entries[0].expected_gift_names=[];a=activity(p)
    a['rules'][0].update(threshold=0,scope=[{'rdSkuType':'7','skuList':[{'pfSkuId':p.entries[0].sku_id}]}])
    r=compare_observation(p,p.entries[0],'gift',receipt(p,gifts=[],oms={'state':'READ_COMPLETE','activities':[a]}))
    assert r['status']=='FAIL' and 'OMS' in r['reason'] and '额外' in r['required_action']


def test_memo_price_and_gift_changes_are_explicit_configuration_differences():
    p=fixed_plan();s=standard(p,kind='memo',memo='新口令');a=activity(p,buyer_memo='新口令,备用口令')
    a['rules'][0]['threshold']=109;a['rules'][0]['gifts'][0]['title']='粉色化妆包'
    r=compare_rule(s,[a],datetime.now(timezone.utc))
    assert r['status']=='FAIL' and '99' in r['reason'] and '109' in r['reason'] and '赠品' in r['reason']
    assert any(c['field']=='备注口令' and c['status']=='PASS' for c in r['comparisons'])


def test_expired_presale_and_unrecognized_play_affect_only_their_rule():
    p=fixed_plan();s=standard(p);a=activity(p)
    a['status']='9';assert compare_rule(s,[a],datetime.now(timezone.utc))['status']=='UNKNOWN'
    s['end']=(datetime.now(timezone.utc)-timedelta(days=1)).isoformat()
    assert compare_rule(s,[a],datetime.now(timezone.utc))['status']=='NOT_APPLICABLE'
    s=standard(p,issues=['新玩法的赠送选择方式未写清'])
    r=evaluate(p,[receipt(p)],{},gift_configuration={'state':'READ_COMPLETE','captured_at':datetime.now(timezone.utc).isoformat(),'activities':[a]})
    assert r['results'][0]['status']=='PASS'
    assert compare_rule(s,[a],datetime.now(timezone.utc))['reason'].endswith('新玩法的赠送选择方式未写清')


@pytest.mark.parametrize('date_cell,gift_cell',[('F6','G7'),('Z6','AA7')])
def test_next_period_new_name_new_cells_and_dates_are_read_without_current_ids(date_cell,gift_cell):
    start='2027-03-01T00:00:00+08:00';end='2027-03-31T23:59:59+08:00'
    cells={date_cell:{'value':'2027.3.1-2027.3.31'},gift_cell:{'value':'备注 “春季口令“ 满157元赠春季旅行袋'}}
    books={'next-file':{'sheets':[{'name':'春季赠品','cells':cells,'hidden':False}]}}
    found=extract_standards(books,'春季现货',start,end)
    assert len(found)==1 and found[0]['gifts']==[{'name':'春季旅行袋','quantity':None}]
    assert found[0]['memo']=='春季口令' and found[0]['threshold']=='157'
    assert found[0]['source'][0]['cell']==gift_cell and found[0]['start'].startswith('2027-03-01')
    assert extract_standards(books,'春季现货','2027-04-01T00:00:00+08:00','2027-04-30T23:59:59+08:00')==[]


def test_rule_preview_cannot_be_changed_when_freezing_plan(tmp_path):
    from biore_review.api import create_app
    from fastapi.testclient import TestClient
    from test_templates import fixture_blob
    app=create_app(tmp_path,'testtoken',background=False,minimum_free=0)
    headers={'Authorization':'Bearer testtoken'}
    with TestClient(app) as client:
        imported=app.state.service.import_file(fixture_blob()[0],'synthetic.xlsx')
        p=fixed_plan();p.artifact_ids=[imported['artifact_id']]
        preview=client.post('/api/v1/gift-standards/preview',headers=headers,json={'artifact_ids':p.artifact_ids,'phase':p.phase,'phase_start':p.phase_start,'phase_end':p.phase_end})
        assert preview.status_code==200
        p.gift_rule_standards=preview.json()['rules']
        assert client.post('/api/v1/plans',headers=headers,json=p.model_dump()).status_code==200
        p.gift_rule_standards=[standard(p)]
        assert client.post('/api/v1/plans',headers=headers,json=p.model_dump()).status_code==400


@pytest.mark.parametrize('count',[101,157])
def test_record_totals_are_not_capped_at_one_hundred(count):
    p=fixed_plan();base=p.entries[0].model_dump()
    p.entries=[type(p.entries[0]).model_validate({**base,'id':str(i),'item_id':str(800000000000+i),'sku_id':str(6000000000000+i)}) for i in range(count)]
    checked=PlanInput.model_validate(p.model_dump())
    r=evaluate(checked,[],{})
    assert len(r['results'])==count and r['expected']==count


def test_actual_xlsx_import_has_all_157_product_rows_with_new_gift_names():
    import io
    from openpyxl import Workbook
    from biore_review.workbook import read_xlsx,preview
    from test_templates import mapped
    workbook=Workbook();sheet=workbook.active;sheet.title='下一期商品'
    sheet.append(['商品ID','SKU ID','活动价','实际到手价','赠品'])
    for i in range(157):sheet.append([str(800000000000+i//2),str(6000000000000+i),99,79,'新一期旅行收纳袋'])
    content=io.BytesIO();workbook.save(content);book=read_xlsx(content.getvalue())
    block,=preview(book)['sheets'][0]['blocks']
    result=mapped(book,block)
    assert len(result['entries'])==157 and not result['excluded']
    assert len({e['item_id'] for e in result['entries']})==79
    assert all(e['expected_gift_names']==[{'name':'新一期旅行收纳袋','quantity':None}] for e in result['entries'])


def test_oms_evidence_is_preserved_when_qianniu_read_fails(tmp_path):
    from fastapi.testclient import TestClient
    from biore_review.api import create_app
    from biore_review.models import Observation
    from test_collectors import UI,pair,beat
    from test_oms_gifts import fixture
    app=create_app(tmp_path,'testtoken',background=False,minimum_free=0)
    with TestClient(app) as c:
        p=fixed_plan();p.entries[0].expected_gift_names=[{'name':'构造赠品','quantity':None}]
        pid=c.post('/api/v1/plans',headers=UI,json=p.model_dump()).json()['id']
        rid=c.post('/api/v1/runs',headers=UI,json={'plan_id':pid,'auto_collect':True}).json()['id']
        h=pair(c);beat(c,rid,h)
        batch=fixture(p)
        bad=copy.deepcopy(batch);bad['details'][0]['fields_sha256']='bad'
        assert c.post(f'/api/v1/collector/{rid}/oms-gifts',headers=h,json=bad).status_code==400
        assert c.post(f'/api/v1/collector/{rid}/oms-gifts',headers=h,json=batch).status_code==200
        artifact=app.state.store.get('run',rid)['gift_configuration_artifact']
        app.state.service.observe(rid,Observation(**obs(module='gift',complete=False,error='千牛读取失败')),None)
        finished=app.state.service.finish(rid)
        assert finished['report']['results'][0]['reason_code']=='SOURCE_INCOMPLETE'
        assert finished['report']['gift_rule_results'][0]['activity_code']=='PM261020132176'
        import zipfile,io
        archive=zipfile.ZipFile(io.BytesIO(app.state.service.package(rid)))
        assert 'objects/'+artifact in archive.namelist()

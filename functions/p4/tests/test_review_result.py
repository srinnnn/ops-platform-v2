"""Real ANF business output projected through synthetic, leased P4 requests."""
from copy import deepcopy
from datetime import datetime, timedelta
import json
from pathlib import Path

from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest
from pydantic import ValidationError

from p4.pilot import create_pilot_app
from p4.pilot_state import projection
from p4.review_result_schema import MAX_RESULT_BYTES, ReviewResult, result_projection
from p4.tools.anf.anf.domain import Activity, SHANGHAI, compare_stage_products, find_label_conflicts, store_for_brand


def original_result(brand='ANF'):
    at = datetime(2026, 12, 7, 12, tzinfo=SHANGHAI)
    product = compare_stage_products('current', 'baseline', ['BASE'], ['BASE', 'ADD', 'ADD'], ['ADD'], ['BASE', 'EXTRA', 'EXTRA'])
    activities = [Activity('P'+str(i), 'Synthetic activity '+str(i), '生效中', at-timedelta(hours=1),
                    at+timedelta(hours=1), 'SYNTHETIC LABEL', (store_for_brand(brand),)) for i in (123,124)]
    return dict(review_id='synthetic-review', brand=brand, file_sha256='a'*64, state='COMPLETED', errors=[],
        log_failed=False, archive_status='SAVED', request=dict(activity_id='P123', sheets=['current'],
            baseline_sheet='baseline', filters=[], product_source='DATA_QUERY'),
        product_check=dict(status='MISMATCH', sheets=[product]),
        conflict_check=dict(status='CONFLICT', conflicts=find_label_conflicts(activities,at,brand)))


def pass_original_result():
    raw=original_result()
    raw['product_check']=dict(status='MATCH',sheets=[compare_stage_products('current','baseline',['BASE'],
        ['BASE','ADD','ADD'],['ADD'],['BASE','ADD','ADD'])])
    raw['conflict_check']=dict(status='CLEAR',conflicts=[])
    return raw


def test_pass_requires_real_nonempty_comparison_and_complete_conflict_scan():
    result=result_projection(pass_original_result())
    assert result['complete'] and result['outcome']=='PASS'
    fixture=Path(__file__).parent/'fixtures/af_hco_review_result_pass_v1.json'
    assert result==json.loads(fixture.read_text(encoding='utf8'))
    bad=deepcopy(result);row=bad['products']['sheets'][0]
    for key in ('file_product_rows','file_unique_count','backend_record_count','backend_unique_count','matched_count','file_duplicate_count','backend_duplicate_count'):row[key]=0
    row['file_duplicates']=row['backend_duplicates']=dict(total=0,items=[],truncated=False)
    row['stage']=None
    with pytest.raises(ValidationError):ReviewResult.model_validate(bad)


@pytest.mark.parametrize('brand', ['ANF','HCO'])
def test_real_algorithm_projection_and_shared_fixture(brand):
    result = result_projection(original_result(brand))
    assert result['outcome'] == 'FAIL' and result['complete']
    row = result['products']['sheets'][0]
    assert row['missing_in_activity'] == dict(total=1,items=['ADD'],truncated=False)
    assert row['extra_in_activity'] == dict(total=1,items=['EXTRA'],truncated=False)
    assert row['file_duplicates'] == dict(total=1,items=[dict(code='ADD',count=2)],truncated=False)
    assert row['backend_duplicates']['items'] == [dict(code='EXTRA',count=2)]
    assert row['stage']['added_count'] == 1 and 'new_unique_count' not in row['stage']
    assert result['labels']['conflicts_total'] == 1 and result['labels']['observed_conflicts'] == 1
    assert result['labels']['conflicts'][0]['activity_ids'] == ['P123','P124']
    expected = json.loads((Path(__file__).parent/'fixtures/af_hco_review_result_v1.json').read_text(encoding='utf8'))
    assert result == expected
    assert 'store' not in json.dumps(result)


def test_partial_collection_and_missing_counts_cannot_pass():
    raw = original_result()
    raw['state']='PARTIAL';raw['errors']=[dict(diagnostic='private')]
    raw['conflict_check']['status']='UNKNOWN'
    result=result_projection(raw)
    assert result['outcome']=='UNKNOWN' and not result['complete']
    assert result['labels']['conflicts_total'] is None and result['labels']['observed_conflicts']==1
    raw=original_result();del raw['product_check']['sheets'][0]['matched_count']
    result=result_projection(raw)
    assert result['outcome']=='UNKNOWN' and result['products']['sheets'][0]['matched_count'] is None
    assert not result['products']['complete']
    raw=pass_original_result()
    raw['collection']=json.loads((Path(__file__).parent/'fixtures/af_hco_collection_v1.json').read_text(encoding='utf8'))
    assert result_projection(raw)['outcome']=='UNKNOWN'
    raw=pass_original_result();raw['conflict_check'].update(source_activity_count=3,candidate_count=3,details_read=2)
    assert result_projection(raw)['outcome']=='UNKNOWN'


def test_bounds_keep_true_totals_and_never_change_identifiers():
    raw=original_result();row=raw['product_check']['sheets'][0]
    # All count fields still come from the original business algorithm.
    current=['BASE']+['CODE'+str(i) for i in range(15)]+['LONG'+'x'*129]
    raw['product_check']['sheets']=[compare_stage_products('current','baseline',['BASE'],current,current[1:],['BASE'])]*12
    raw['conflict_check']['conflicts']*=12
    raw['conflict_check']['conflicts'][0]=deepcopy(raw['conflict_check']['conflicts'][0])
    raw['conflict_check']['conflicts'][0]['label']='x'*257
    result=result_projection(raw)
    assert result['products']['sheets_total']==12 and len(result['products']['sheets'])==10 and result['products']['truncated']
    difference=result['products']['sheets'][0]['missing_in_activity']
    assert difference['total']==16 and len(difference['items'])==10 and difference['truncated']
    assert all(code in current for code in difference['items'])
    assert result['labels']['conflicts_total']==12 and result['labels']['observed_conflicts']==12
    assert len(result['labels']['conflicts'])==10 and result['labels']['truncated']
    assert all(item['label']=='SYNTHETIC LABEL' for item in result['labels']['conflicts'])


def test_multibyte_details_respect_existing_workspace_budget_without_falsifying_totals():
    raw=original_result()
    current=['BASE']+['编'*120+str(i) for i in range(20)]
    actual=['BASE']+['号'*120+str(i) for i in range(20)]
    raw['product_check']['sheets']=[compare_stage_products('current','baseline',['BASE'],current,current[1:],actual)]*10
    result=result_projection(raw)
    assert len(json.dumps(result,ensure_ascii=False,separators=(',',':')).encode('utf8'))<=MAX_RESULT_BYTES
    assert all(sheet['missing_in_activity']['total']==20 and sheet['extra_in_activity']['total']==20 for sheet in result['products']['sheets'])
    assert any(len(sheet['missing_in_activity']['items'])<10 or len(sheet['extra_in_activity']['items'])<10 for sheet in result['products']['sheets'])
    assert result['complete'] and result['outcome']=='FAIL'


@pytest.mark.parametrize('change', [
    lambda r:r.update(schema_version=True), lambda r:r.update(outcome='PASS'),
    lambda r:r['products']['sheets'][0].update(matched_count=100),
    lambda r:r['products']['sheets'][0]['missing_in_activity'].update(total=0),
    lambda r:r['labels'].update(conflicts_total=0),
    lambda r:r['labels']['conflicts'][0].update(overlap_start='2026-12-07T01:00:00'),
    lambda r:r['products']['sheets'][0]['file_duplicates']['items'][0].update(count=1),
    lambda r:r['products']['sheets'][0]['stage'].update(added_count=100),
    lambda r:r['products']['sheets'][0]['file_duplicates'].update(total=0,items=[],truncated=False),
])
def test_projection_schema_rejects_contradictory_facts(change):
    result=result_projection(original_result());change(result)
    with pytest.raises(ValidationError):ReviewResult.model_validate(result)


class Authority:
    def employee(self,request,brand,app,action):
        if request.headers.get('x-owner')!='employee' or request.headers.get('x-brand')!=brand:
            raise HTTPException(403,'PERMISSION_DENIED')
        return 'employee'
    def devices(self,*scope):return self
    def lease(self,request,task):
        if request.headers.get('authorization')!='Bearer synthetic-device':raise HTTPException(403,'PERMISSION_DENIED')


@pytest.mark.parametrize('brand',['ANF','HCO'])
def test_result_binding_persistence_and_existing_summary_projection(tmp_path,brand):
    app_id='p4-anf-hco-review';scope=dict(brand=brand,tool='anf',brand_id=brand.lower(),application_id=app_id,shop_id=brand+'-shop')
    app=create_pilot_app(tmp_path,Authority(),[scope]);workspace=app.state.pilot
    with TestClient(app) as api:
        raw=original_result(brand)
        body={k:scope[k] for k in ('tool','brand_id','application_id','shop_id')}
        body.update(operation='activity_review',standard_sha256=raw['file_sha256'],parameters=raw['request'])
        created=api.post('/api/p4/v1/tasks',headers={'x-owner':'employee','x-brand':brand.lower(),'Idempotency-Key':'one'},json=body)
        assert created.status_code==201,created.text
        tid=created.json()['task_id'];workspace.changes(tid,dict(execution_id='synthetic-execution'))
        path='/api/p4/v1/tasks/'+tid+'/results';headers={'Authorization':'Bearer synthetic-device'}
        details=dict(review=raw,review_result=result_projection(raw),output_sha256='b'*64,output_size=100)
        for field in ('brand','file_sha256','review_id'):
            bad=deepcopy(details);bad['review'][field]='wrong'
            assert api.post(path,headers=headers,json=dict(result_id=raw['review_id'],details=bad)).status_code==422
        bad=deepcopy(details);bad['review_result']['review_id']='another-review'
        assert api.post(path,headers=headers,json=dict(result_id=raw['review_id'],details=bad)).status_code==422
        for field,value in [('activity_id','P999'),('sheets',['other']),('product_source','PAGE')]:
            bad=deepcopy(details);bad['review']['request'][field]=value
            assert api.post(path,headers=headers,json=dict(result_id=raw['review_id'],details=bad)).status_code==422
        assert api.post(path,json=dict(result_id=raw['review_id'],details=details)).status_code==403
        posted=api.post(path,headers=headers,json=dict(result_id=raw['review_id'],details=details))
        assert posted.status_code==200,posted.text
        saved=workspace.state.get(tid)
        assert saved['state']=='ARCHIVE_PENDING' and saved['review_outcome']=='FAIL'
        projected=projection({**saved,'_pilot_archive':{}})
        assert projected['review_result']==details['review_result']
        assert 'diagnostic' not in json.dumps(projected)
        assert api.post(path,headers=headers,json=dict(result_id=raw['review_id'],details=details)).json()==posted.json()


@pytest.mark.parametrize('case',['wrong-baseline','missing-stage','unexpected-stage','duplicate-sheet','missing-sheet','valid-truncation'])
def test_result_stage_and_all_projected_sheets_match_original_plan(tmp_path,case):
    app_id='p4-anf-hco-review'
    scope=dict(brand='ANF',tool='anf',brand_id='anf',application_id=app_id,shop_id='ANF-shop')
    raw=pass_original_result()
    if case in ('duplicate-sheet','missing-sheet'):
        raw['request']['sheets']=['current','second']
        second=deepcopy(raw['product_check']['sheets'][0]);second['sheet_name']='second'
        raw['product_check']['sheets'].append(second)
    if case=='valid-truncation':
        raw['request']['sheets']=['current'+str(i) for i in range(12)]
        raw['product_check']['sheets']=[dict(raw['product_check']['sheets'][0],sheet_name=name) for name in raw['request']['sheets']]
    if case=='unexpected-stage':raw['request']['baseline_sheet']=None
    result=result_projection(raw)
    if case=='wrong-baseline':result['products']['sheets'][0]['stage']['baseline_sheet']='wrong-baseline'
    if case=='missing-stage':result['products']['sheets'][0]['stage']=None
    if case=='duplicate-sheet':result['products']['sheets'][1]['sheet_name']='current'
    if case=='missing-sheet':
        result['products']['sheets'].pop();result['products']['sheets_total']=1
    app=create_pilot_app(tmp_path,Authority(),[scope]);workspace=app.state.pilot
    with TestClient(app) as api:
        body={k:scope[k] for k in ('tool','brand_id','application_id','shop_id')}
        body.update(operation='activity_review',standard_sha256=raw['file_sha256'],parameters=raw['request'])
        created=api.post('/api/p4/v1/tasks',headers={'x-owner':'employee','x-brand':'anf','Idempotency-Key':'one'},json=body)
        assert created.status_code==201,created.text
        tid=created.json()['task_id'];workspace.changes(tid,dict(execution_id='synthetic-execution'))
        before=workspace.state.get(tid)
        details=dict(review=raw,review_result=result,output_sha256='b'*64,output_size=100)
        posted=api.post('/api/p4/v1/tasks/'+tid+'/results',headers={'Authorization':'Bearer synthetic-device'},
            json=dict(result_id=raw['review_id'],details=details))
        if case=='valid-truncation':
            assert posted.status_code==200,posted.text
            assert workspace.state.get(tid)['review_result']['products']==result['products']
            assert result['products']['sheets_total']==12 and len(result['products']['sheets'])==10
        else:
            assert posted.status_code==422,posted.text
            assert workspace.state.get(tid)==before

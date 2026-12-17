"""One-time schedule writes and recovery with real P4/Core device adapters."""
from datetime import datetime,timedelta,timezone
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from io import BytesIO
import json
from threading import Event

import httpx
from fastapi.testclient import TestClient
from openpyxl import Workbook
import pytest

from p4.core_files import ServiceFileReceipt
from p4.pilot import create_pilot_app
from p4.pilot_authority import PilotAuthority
from p4.web_authority import SESSION,CSRF

ORIGIN='https://pilot.test';APP='p4-anf-hco-review'
HEADERS={'Origin':ORIGIN,'X-CSRF-Token':'synthetic-csrf'}


class Files:
    def __init__(self):self.http=httpx.Client(base_url=ORIGIN+'/api/core/v1/',transport=httpx.MockTransport(lambda r:httpx.Response(200)))
    def workload_bearer(self):return 'synthetic'
    def upload(self,scope,operation_id,role,name,content,sha256):return ServiceFileReceipt(operation_id,'file-'+operation_id,len(content),sha256,role,name)
    def receipt(self,*args):return None


@pytest.fixture
def setup(tmp_path):
    facts={'rows':[],'writes':[],'mode':'normal','reads':0,'immediate':None,'immediate_writes':[]}
    def core(req):
        path=req.url.path;owner=req.headers.get('cookie','').split(SESSION+'=')[-1].split(';')[0]
        if path.endswith('/me'):return httpx.Response(200,json={'employee_id':owner})
        if path.endswith('/me/permissions'):return httpx.Response(200,json={'employee_id':owner,'brand_id':req.url.params['brand_id'],
            'permissions':[dict(module_id='P4',application_id=APP,action=a) for a in ('view','execute','file.upload')]})
        if '/service-task-bindings/' in path:return httpx.Response(200,json={'state':'ACTIVE','binding_id':'synthetic-binding'})
        if '/my-review-executions/' in path:
            if facts.get('execution_read_error'):
                status, code = facts['execution_read_error']
                return httpx.Response(status, json={'error': {'code': code}})
            if facts['rows']:
                row=facts['rows'][0]
                return httpx.Response(200,json={'task_id':row['task_id'],'execution_id':row['execution_id'],
                    'source_application':'ops-p4-review','dispatch_state':'QUEUED' if row['status']=='DISPATCHED' else row['status']})
            if facts['immediate']:return httpx.Response(200,json=facts['immediate'])
            return httpx.Response(404,json={'error':{'code':'RESOURCE_NOT_FOUND'}})
        if path.endswith('/my-review-executions') and req.method=='POST':
            body=json.loads(req.content);facts['immediate_writes'].append(body)
            facts['immediate']={'task_id':body['task_id'],'execution_id':'immediate-one','source_application':'ops-p4-review','dispatch_state':'QUEUED'}
            return httpx.Response(202,json=facts['immediate'])
        if path.endswith('/lease-checks'):
            if req.headers.get('authorization')!='Bearer synthetic-device':return httpx.Response(403)
            body=json.loads(req.content)
            return httpx.Response(200,json={**body,'employee_id':'employee','execution_id':path.split('/')[-2],'execution_target':'EMPLOYEE_AGENT'})
        if path.endswith('/my-review-schedules'):
            if req.method=='GET':
                facts['reads']+=1
                if facts['mode']=='read-error':raise httpx.ReadTimeout('synthetic read unavailable',request=req)
                return httpx.Response(200,json={'items':facts['rows']})
            body=json.loads(req.content);facts['writes'].append(body)
            assert req.headers['origin']==ORIGIN and req.headers['x-csrf-token']=='synthetic-csrf'
            due=datetime.fromisoformat(body['due_at']);envelope=body['envelope']
            assert datetime.fromisoformat(envelope['expires_at'].replace('Z','+00:00'))==due+timedelta(hours=2)
            assert envelope['required_runtime_capabilities']==['review'] and envelope['execution_target']=='EMPLOYEE_AGENT'
            if facts['mode']=='rejected':return httpx.Response(facts.get('rejection_status',422),json={'error':{'code':facts.get('rejection_code','REVIEW_SCHEDULE_OUTSIDE_BINDING')}})
            if facts['mode']=='unknown-not-found':raise httpx.ReadTimeout('synthetic unknown',request=req)
            row=dict(task_id=envelope['task_id'],brand_id=envelope['brand_id'],application_id=APP,
                due_at=body['due_at'],status='SCHEDULED',schedule_id='schedule-one',execution_id='execution-one')
            facts['rows'].append(row)
            if facts['mode']=='unknown-applied':raise httpx.ReadTimeout('synthetic lost response',request=req)
            return httpx.Response(201,json=row)
        raise AssertionError(path)
    files=Files();authority=PilotAuthority(ORIGIN,ORIGIN,files,transport=httpx.MockTransport(core))
    scopes=[dict(brand=b,tool='anf',brand_id=b.lower(),application_id=APP,shop_id=b+'-shop') for b in ('ANF','HCO')]
    app=create_pilot_app(tmp_path/'p4',authority,scopes,service=files)
    with TestClient(app,base_url=ORIGIN) as api:
        api.cookies.update({SESSION:'employee',CSRF:'synthetic-csrf'})
        yield api,app.state.pilot,facts
    files.http.close()


def prepared(api,brand='ANF',upload=True):
    book=Workbook();book.active.title='plan';book.active.append(['Brand','Price Flag','商品编号']);book.active.append([brand,'RL','SYNTHETIC01'])
    output=BytesIO();book.save(output);book.close();content=output.getvalue()
    body=dict(tool='anf',brand_id=brand.lower(),application_id=APP,shop_id=brand+'-shop',operation='activity_review',
        standard_sha256=sha256(content).hexdigest(),parameters=dict(activity_id='P123',sheets=['plan']))
    created=api.post('/api/p4/v1/tasks',headers={**HEADERS,'Idempotency-Key':'original'},json=body)
    assert created.status_code==201,created.text
    tid=created.json()['task_id']
    if upload:
        result=api.put('/api/p4/v1/tasks/'+tid+'/original',content=content,headers={**HEADERS,'X-P4-Filename':'source.xlsx'})
        assert result.status_code==200,result.text
    return '/api/p4/v1/tasks/'+tid


@pytest.mark.parametrize('brand',['ANF','HCO'])
def test_schedule_and_read_only_authoritative_state_projection(setup,brand):
    api,workspace,facts=setup;path=prepared(api,brand);due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    posted=api.post(path+'/schedule',headers=HEADERS,json={'due_at':due})
    assert posted.status_code==200,posted.text
    task=posted.json();assert task['state']=='SCHEDULED' and task['schedule_status']=='SCHEDULED'
    assert task['schedule_id']=='schedule-one' and task['scheduled_for']==due
    assert '_schedule_attempted' not in task
    assert api.post(path+'/dispatch',headers=HEADERS).status_code==409
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).json()==task
    assert len(facts['writes'])==1
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':(datetime.now(timezone.utc)+timedelta(hours=2)).isoformat()}).status_code==409
    original=workspace.state.get(task['task_id']);changes=workspace.state.store.db.total_changes
    facts['rows'][0]['status']='DISPATCHED'
    assert api.get(path).json()['state']=='QUEUED'
    listing=api.get('/api/p4/v1/tasks',params={'brand_id':brand.lower(),'application_id':APP}).json()
    assert listing['items'][0]['state']=='QUEUED'
    assert workspace.state.get(task['task_id'])==original and workspace.state.store.db.total_changes==changes
    facts['rows'][0]['status']='CANCELLED'
    assert api.get(path).json()['state']=='CANCELLED'


@pytest.mark.parametrize('mode',['unknown-applied','unknown-not-found'])
def test_unknown_submission_only_recovers_same_core_schedule_without_reposting(setup,mode):
    api,workspace,facts=setup;path=prepared(api);due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    facts['mode']=mode
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==503
    assert len(facts['writes'])==1
    facts['mode']='normal'
    before=workspace.state.get(path.split('/')[-1]);changes=workspace.state.store.db.total_changes
    read=api.get(path)
    assert read.status_code==200,read.text
    assert read.json()['state']==('SCHEDULED' if mode=='unknown-applied' else 'UNKNOWN')
    if mode=='unknown-applied':assert read.json()['schedule_id']=='schedule-one' and read.json()['execution_id']=='execution-one'
    listing=api.get('/api/p4/v1/tasks',params={'brand_id':'anf','application_id':APP}).json()['items'][0]
    lookup=api.get('/api/p4/v1/anf/task-preparations',params={'brand_id':'anf','application_id':APP,'shop_id':'ANF-shop','idempotency_key':'original'}).json()['task']
    assert listing['state']==lookup['state']==read.json()['state']
    assert workspace.state.store.db.total_changes==changes and workspace.state.get(path.split('/')[-1])==before
    recovered=api.post(path+'/schedule',headers=HEADERS,json={'due_at':due})
    assert recovered.status_code==(200 if mode=='unknown-applied' else 503),recovered.text
    assert len(facts['writes'])==1
    assert workspace.state.store.db.execute('SELECT count(*) FROM tasks').fetchone()[0]==1
    if mode=='unknown-applied':assert recovered.json()['execution_id']=='execution-one'


@pytest.mark.parametrize('winner',['schedule','immediate'])
def test_immediate_and_schedule_choose_mode_atomically_at_mutation(setup,winner,monkeypatch):
    api,workspace,facts=setup;path=prepared(api);due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    waiting=Event();release=Event();original=workspace.authority.bind
    blocked='/dispatch' if winner=='schedule' else '/schedule'
    def bind(request,task):
        original(request,task)
        if request.url.path.endswith(blocked):
            waiting.set()
            assert release.wait(5),'competing request never finished'
    monkeypatch.setattr(workspace.authority,'bind',bind)
    def immediate():return api.post(path+'/dispatch',headers=HEADERS)
    def scheduled():return api.post(path+'/schedule',headers=HEADERS,json={'due_at':due})
    loser=immediate if winner=='schedule' else scheduled
    winning=scheduled if winner=='schedule' else immediate
    with ThreadPoolExecutor(max_workers=1) as executor:
        future=executor.submit(loser)
        assert waiting.wait(5),'request did not reach interleaving point'
        try:
            accepted=winning()
            assert accepted.status_code==200,accepted.text
        finally:release.set()
        rejected=future.result(timeout=5)
    assert rejected.status_code==409,rejected.text
    task=workspace.state.get(path.split('/')[-1])
    if winner=='schedule':assert len(facts['writes'])==1 and facts['immediate_writes']==[] and task['state']=='SCHEDULED'
    else:assert facts['writes']==[] and len(facts['immediate_writes'])==1 and task['state']=='QUEUED' and task.get('scheduled_for') is None


def test_unknown_applied_schedule_can_run_after_pure_read_without_hidden_remember(setup):
    api,workspace,facts=setup;path=prepared(api);due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    facts['mode']='unknown-applied'
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==503
    facts['mode']='normal';facts['rows'][0]['status']='DISPATCHED'
    before=workspace.state.get(path.split('/')[-1]);changes=workspace.state.store.db.total_changes
    assert api.get(path).json()['execution_id']=='execution-one'
    device={'Authorization':'Bearer synthetic-device','X-P4-Execution-Id':'execution-one','X-P4-Resource-Id':'resource',
        'X-P4-Lease-Id':'lease','X-P4-Fencing-Token':'1','X-P4-Resource-Generation':'1'}
    assert api.get(path+'/input',headers=device).json()['execution_id']=='execution-one'
    assert workspace.state.get(path.split('/')[-1])==before and workspace.state.store.db.total_changes==changes
    denied=api.get(path+'/input',headers={**device,'Authorization':'Bearer wrong-device'})
    assert denied.status_code==403
    progress=api.post(path+'/progress',headers=device,json={'revision':1,'status':'RUNNING'})
    assert progress.status_code==200,progress.text
    stored=workspace.state.get(path.split('/')[-1])
    assert stored['execution_id']=='execution-one' and stored['state']=='RUNNING'
    assert len(facts['writes'])==1 and facts['immediate_writes']==[]


def test_explicit_core_rejection_can_retry_original_request(setup):
    api,_,facts=setup;path=prepared(api);due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    facts['mode']='rejected'
    first=api.post(path+'/schedule',headers=HEADERS,json={'due_at':due})
    assert first.status_code==422
    facts['mode']='normal'
    second=api.post(path+'/schedule',headers=HEADERS,json={'due_at':due})
    assert second.status_code==200,second.text
    assert facts['writes'][0]==facts['writes'][1]


def test_explicit_not_applied_with_authoritative_absence_allows_audited_due_correction(setup):
    api,workspace,facts=setup;path=prepared(api);old=(datetime.now(timezone.utc)+timedelta(days=8)).isoformat()
    facts['mode']='rejected'
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':old}).status_code==422
    original_task=workspace.state.get(path.split('/')[-1]);changes=workspace.state.store.db.total_changes
    rejected=api.get(path)
    assert rejected.status_code==200,rejected.text
    assert rejected.json()['state']=='PREPARED'
    assert rejected.json()['schedule_rejection']=={'outcome':'NOT_APPLIED','due_at':old,'code':'REVIEW_SCHEDULE_OUTSIDE_BINDING'}
    assert workspace.state.get(path.split('/')[-1])==original_task and workspace.state.store.db.total_changes==changes
    facts['mode']='normal';new=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    corrected=api.post(path+'/schedule',headers=HEADERS,json={'due_at':new})
    assert corrected.status_code==200,corrected.text
    assert corrected.json()['scheduled_for']==new
    assert 'schedule_rejection' not in corrected.json() and 'schedule_rejection' not in api.get(path).json()
    original,applied=facts['writes']
    assert original['envelope']['task_id']==applied['envelope']['task_id']
    assert original['envelope']['idempotency_key']==applied['envelope']['idempotency_key']
    assert original['envelope']['issued_at']==applied['envelope']['issued_at']
    task=workspace.state.get(path.split('/')[-1]);history=task['_schedule_corrections'][0]
    assert history['previous_due_at']==old and history['due_at']==new and history['rejection_code']=='REVIEW_SCHEDULE_OUTSIDE_BINDING'
    assert '_schedule_corrections' not in corrected.json()


@pytest.mark.parametrize('status,code',[(401,'UNAUTHENTICATED'),(403,'PERMISSION_DENIED'),(422,'VALIDATION_ERROR'),
    (422,'REVIEW_SCHEDULE_OUTSIDE_BINDING'),(422,'REVIEW_SCHEDULE_OUTSIDE_ENVELOPE'),(422,'SCHEMA_UNSUPPORTED')])
def test_recorded_rejection_requires_authorized_absence_and_public_whitelist(setup,status,code):
    api,workspace,facts=setup;path=prepared(api);due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    facts.update(mode='rejected',rejection_status=status,rejection_code=code)
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==status
    facts['mode']='normal';before=workspace.state.get(path.split('/')[-1]);changes=workspace.state.store.db.total_changes
    for result in [api.get(path),api.get('/api/p4/v1/tasks',params={'brand_id':'anf','application_id':APP}),
            api.get('/api/p4/v1/anf/task-preparations',params={'brand_id':'anf','application_id':APP,'shop_id':'ANF-shop','idempotency_key':'original'})]:
        assert result.status_code==200,result.text
        value=result.json();value=value['items'][0] if 'items' in value else value.get('task',value)
        assert value['state']=='PREPARED' and value['schedule_rejection']=={'outcome':'NOT_APPLIED','due_at':due,'code':code}
        assert '_schedule_rejections' not in value and '_schedule_attempted' not in value
    assert workspace.state.get(path.split('/')[-1])==before and workspace.state.store.db.total_changes==changes


@pytest.mark.parametrize('mode',['unknown-applied','unknown-not-found'])
def test_new_attempt_after_rejection_never_reuses_old_not_applied_projection(setup,mode):
    api,_,facts=setup;path=prepared(api);old=(datetime.now(timezone.utc)+timedelta(days=8)).isoformat()
    facts['mode']='rejected'
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':old}).status_code==422
    assert api.get(path).json()['schedule_rejection']['due_at']==old
    due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat();facts['mode']=mode
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==503
    facts['mode']='normal';read=api.get(path)
    assert read.status_code==200,read.text
    assert 'schedule_rejection' not in read.json()
    assert read.json()['state']==('SCHEDULED' if mode=='unknown-applied' else 'UNKNOWN')
    assert len(facts['writes'])==2 and facts['immediate_writes']==[]


@pytest.mark.parametrize('failure',[(404,'OTHER_NOT_FOUND'),(403,'PERMISSION_DENIED'),(503,'DEPENDENCY_UNAVAILABLE')])
def test_authority_error_after_rejection_is_never_not_applied(setup,failure):
    api,workspace,facts=setup;path=prepared(api);due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    facts['mode']='rejected'
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==422
    facts.update(mode='normal',execution_read_error=failure)
    before=workspace.state.get(path.split('/')[-1]);changes=workspace.state.store.db.total_changes
    read=api.get(path)
    assert read.status_code==(403 if failure[0]==403 else 503) and 'NOT_APPLIED' not in read.text
    assert workspace.state.get(path.split('/')[-1])==before and workspace.state.store.db.total_changes==changes


@pytest.mark.parametrize('change',[
    lambda task:task.update(execution_contract='old'),
    lambda task:task.update(_schedule_attempted=True),
    lambda task:task.update(_schedule_attempted=None),
    lambda task:task['_schedule_rejections'][-1].update(due_at='2020-01-01T00:00:00Z'),
    lambda task:task['_schedule_rejections'][-1].update(code='ARBITRARY_PRIVATE_ERROR'),
    lambda task:task['_schedule_rejections'][-1].update(code={'token':'private'}),
])
def test_missing_new_contract_or_precise_rejection_evidence_remains_unknown(setup,change):
    api,workspace,facts=setup;path=prepared(api);due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    facts['mode']='rejected'
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==422
    workspace.state.mutate(path.split('/')[-1],change);facts['mode']='normal'
    read=api.get(path)
    assert read.status_code==200 and read.json()['state']=='UNKNOWN' and 'schedule_rejection' not in read.json()


def test_false_like_non_boolean_attempt_evidence_cannot_confirm_rejection(setup):
    from p4.pilot_schedule import known_schedule_rejection
    api,workspace,facts=setup;path=prepared(api);due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    facts['mode']='rejected'
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==422
    task=workspace.state.get(path.split('/')[-1]);task['_schedule_attempted']=0
    assert known_schedule_rejection(task) is None


def test_schedule_authority_unavailable_after_rejection_cannot_confirm_absence(setup):
    api,workspace,facts=setup;path=prepared(api);due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    facts['mode']='rejected'
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==422
    facts['mode']='read-error';before=workspace.state.get(path.split('/')[-1]);changes=workspace.state.store.db.total_changes
    read=api.get(path)
    assert read.status_code==503 and 'NOT_APPLIED' not in read.text
    assert workspace.state.get(path.split('/')[-1])==before and workspace.state.store.db.total_changes==changes


def test_existing_core_acceptance_always_wins_over_old_local_rejection(setup):
    api,workspace,facts=setup;path=prepared(api);due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    facts['mode']='rejected'
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==422
    facts['mode']='normal';tid=path.split('/')[-1]
    facts['rows']=[dict(task_id=tid,brand_id='anf',application_id=APP,due_at=due,status='SCHEDULED',
                        schedule_id='original-plan',execution_id='original-execution')]
    before=workspace.state.get(tid);changes=workspace.state.store.db.total_changes
    read=api.get(path)
    assert read.status_code==200 and read.json()['state']=='SCHEDULED'
    assert read.json()['execution_id']=='original-execution' and 'schedule_rejection' not in read.json()
    assert workspace.state.get(tid)==before and workspace.state.store.db.total_changes==changes


def test_retry_started_during_authority_reads_cannot_be_marked_not_applied(setup,monkeypatch):
    from p4 import pilot_schedule
    api,workspace,facts=setup;path=prepared(api);due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    facts['mode']='rejected'
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==422
    facts['mode']='normal';original=pilot_schedule.no_execution
    def concurrent_retry(*args):
        absent=original(*args)
        workspace.state.mutate(path.split('/')[-1],lambda task:task.update(_schedule_attempted=True))
        return absent
    monkeypatch.setattr(pilot_schedule,'no_execution',concurrent_retry)
    read=api.get(path)
    assert read.status_code==200 and read.json()['state']=='UNKNOWN' and 'schedule_rejection' not in read.json()
    assert len(facts['writes'])==1 and facts['immediate_writes']==[]


def test_read_failure_is_not_not_applied_and_cannot_retry_or_change_due(setup):
    api,_,facts=setup;path=prepared(api);due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    facts['mode']='read-error'
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==503
    facts['mode']='normal'
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==503
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':(datetime.now(timezone.utc)+timedelta(hours=2)).isoformat()}).status_code==409
    assert facts['writes']==[]


def test_schedule_requires_frozen_original_identity_contract_and_csrf(setup):
    api,workspace,facts=setup;path=prepared(api,upload=False);due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==409
    # A separate isolated task with a verified original is used for the identity checks.
    api.cookies.set(SESSION,'other')
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==404
    api.cookies.set(SESSION,'employee')
    assert api.post(path+'/schedule',json={'due_at':due}).status_code==403
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':'2026-12-07T12:00:00'}).status_code==422
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':int(datetime.now(timezone.utc).timestamp())+3600}).status_code==422
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due,'repeat':'daily'}).status_code==422
    workspace.changes(path.split('/')[-1],{'execution_contract':None})
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==409
    assert facts['writes']==[]


def test_schedule_cannot_convert_past_or_unknown_immediate_dispatch(setup):
    api,workspace,facts=setup;path=prepared(api)
    past=(datetime.now(timezone.utc)-timedelta(minutes=1)).isoformat()
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':past}).status_code==422
    tid=path.split('/')[-1]
    workspace.changes(tid,{'dispatch_issued_at':datetime.now(timezone.utc).isoformat()})
    due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==409
    assert facts['writes']==[] and 'schedule_id' not in workspace.state.get(tid)


@pytest.mark.parametrize('key,value',[('due_at','2027-01-01T00:00:00Z'),('schedule_id','another'),('execution_id','another'),('status','SUCCESS')])
def test_read_projection_fails_closed_on_mismatched_authority_without_writes(setup,key,value):
    api,workspace,facts=setup;path=prepared(api);due=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()
    assert api.post(path+'/schedule',headers=HEADERS,json={'due_at':due}).status_code==200
    original=workspace.state.get(path.split('/')[-1]);changes=workspace.state.store.db.total_changes
    facts['rows'][0][key]=value
    assert api.get(path).status_code==503
    assert workspace.state.store.db.total_changes==changes and workspace.state.get(path.split('/')[-1])==original


@pytest.mark.parametrize("operation,state,code,expected", [
    ("coupon", "SCHEDULED", 200, "EXPIRED"),
    ("coupon", "QUEUED", 200, "EXPIRED"),
    ("coupon", "QUEUED", 403, "UNKNOWN"),
    ("coupon", "QUEUED", 404, "UNKNOWN"),
    ("coupon", "SCHEDULED", 403, "UNKNOWN"),
    ("price", "SCHEDULED", 200, "UNKNOWN"),
    ("price", "QUEUED", 200, "QUEUED"),
])
def test_expired_coupon_schedule_keeps_dispatch_receipt(operation, state, code, expected):
    from unittest.mock import MagicMock
    from p4.pilot_schedule import projected_schedule

    due = "2026-12-15T12:00:00Z"
    task = dict(tool="rapido", operation=operation, brand_id="rapido", application_id="p4-rapido-review",
                task_id="task", shop_id="shop", employee_id="employee", state=state,
                scheduled_for=due, schedule_id="schedule", execution_id="execution")
    workspace = MagicMock()
    workspace.require_tool.return_value = task
    devices = workspace.authority.devices.return_value
    devices.schedules.return_value = {"schedule": dict(task, due_at=due, status="DISPATCHED")}
    response = devices.session.return_value.__enter__.return_value.get.return_value
    response.status_code = code
    response.json.return_value = {
        "source_application": "ops-p4-review", "execution_id": "execution", "task_id": "task",
        "dispatch_state": "EXPIRED"}
    result = projected_schedule(workspace, object(), task)
    assert result["state"] == expected and result["schedule_status"] == "DISPATCHED"
    assert task["state"] == state
    if code != 200:
        response.json.assert_not_called()

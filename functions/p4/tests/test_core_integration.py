import datetime as dt,hashlib,secrets
from contextlib import closing
import httpx,pytest
from fastapi.testclient import TestClient
from p4 import platform
from p4.platform import CoreClient,create_app

def now():return dt.datetime.now(dt.timezone.utc).isoformat(timespec='microseconds').replace('+00:00','Z')
def test_identity_management_permissions_and_p4_tasks(core,tmp_path,monkeypatch):
    r,b=core['req'],core['brand']
    r('GET','/me',actor='missing',expect=401)
    assert r('GET','/me',actor='user')['employee_id']=='user'
    openings=r('GET',f'/brands/{b}/application-openings')
    assert openings['items'][0]['enabled'] is True
    monkeypatch.setattr(platform, "TOOLS", frozenset({"synthetic"}))
    app=create_app(core['url'],tmp_path/'p4',{'local-operator':'user'})
    with closing(app.state.store.db), TestClient(app) as p:
        body={'tool':'synthetic','brand_id':b,'shop_id':'synthetic-shop','application_id':'p4-review','operation':'review','standard_sha256':'a'*64}
        headers={'X-P4-Identity':'local-operator','Idempotency-Key':'same-task'}
        one=p.post('/api/p4/v1/tasks',json=body,headers=headers);assert one.status_code==201,one.text
        assert p.post('/api/p4/v1/tasks',json=body,headers=headers).json()['task_id']==one.json()['task_id']
        assert p.post('/api/p4/v1/tasks',json={**body,'shop_id':'other'},headers=headers).status_code==409
        assert p.post('/api/p4/v1/tasks',json={**body,'employee_id':'admin'},headers=headers).status_code==422
        assert p.get('/api/p4/v1/tasks/'+one.json()['task_id'],headers={'X-P4-Identity':'missing'}).status_code==401
        # Removing P4 membership must invalidate both new work and reads.
        r('PUT',f'/employees/user/brands/{b}/modules/P4',json={'active':False,'expected_revision':1,'expected_brand_epoch':1,'reason':'revoke'})
        assert p.get('/api/p4/v1/tasks/'+one.json()['task_id'],headers=headers).status_code==403
    with pytest.raises(ValueError):CoreClient(core['url'],'user',mode='production')

def test_audit_metadata_dedup(core):
    r,b=core['req'],core['brand']
    body={'event_id':'p4-event','event_type':'review.completed','occurred_at':now(),'actor_id':'user','brand_id':b,'module_id':'P4','application_id':'p4-review','action':'execute','resource_type':'review','resource_id':'synthetic-task','task_id':'synthetic-task','correlation_id':'correlation','status':'success','duration_ms':1,'error_code':None,'error_summary':None,'source_application':'ops-p4-review','event_schema_version':1}
    assert r('POST','/audit-events',actor='service',expect=202,json=body)['duplicate'] is False
    assert r('POST','/audit-events',actor='service',json=body)['duplicate'] is True
    r('POST','/audit-events',actor='service',expect=403,json={**body,'actor_id':'admin'})
    r('POST','/audit-events',actor='service',expect=409,json={**body,'duration_ms':2})

def test_synthetic_file_hash_and_revocation(core):
    r,b=core['req'],core['brand']; raw=b'P4 SYNTHETIC SAMPLE ONLY'
    data=r('POST','/files',actor='user',expect=201,data={'brand_id':b,'module_id':'P4','application_id':'p4-review','task_id':'synthetic-task'},files={'file':('sample.txt',raw,'text/plain')})
    assert data['sha256']==hashlib.sha256(raw).hexdigest()
    fid=data['file_id']
    auth=r('POST',f'/files/{fid}/access-authorizations',actor='user',expect=201,json={'brand_id':b,'operation':'DOWNLOAD','reason':'synthetic validation'})
    with httpx.Client() as h:
        u=core['url']+f'/api/core/v1/files/{fid}/content'
        kwargs={'params':{'brand_id':b,'authorization_id':auth['authorization_id']},'headers':{'X-Synthetic-Identity':'user'}}
        assert h.get(u,**kwargs).content==raw
        r('PUT',f'/employees/user/brands/{b}/modules/P4',json={'active':False,'expected_revision':1,'expected_brand_epoch':1,'reason':'revoke'})
        assert h.get(u,**kwargs).status_code==403

def test_synthetic_warehouse_batch_readback(core):
    r,b=core['req'],core['brand']
    r('POST','/warehouse/datasets',json={'dataset_id':'p4-summary','schema_version':'1','brand_field':'brand','fields':{'brand':{'type':'string','nullable':False},'count':{'type':'integer','nullable':False}}})
    r('POST','/warehouse/datasets/p4-summary/grants',json={'employee_id':'user','can_read':True,'can_write':True})
    sha=core['control']('warehouse',Brand=b)['sha256']
    body={'brand_id':b,'module_id':'P4','application_id':'p4-review','dataset_id':'p4-summary','schema_version':'1','batch_id':'batch','task_id':'synthetic-task','validated_data_ref':'p4-data','sha256':sha}
    a=r('POST','/warehouse/write-requests',actor='user',expect=202,json=body)
    z=r('POST','/warehouse/write-requests',actor='user',expect=202,json=body)
    assert a['operation_id']==z['operation_id'] and a['state']=='COMMITTED'
    rows=r('POST','/warehouse/queries',actor='user',json={k:body[k] for k in ('brand_id','module_id','application_id','dataset_id','schema_version')}|{'filters':[],'cursor':None,'limit':100})['rows']
    assert rows==[{'brand':b,'count':1}]

def test_agent_lease_cancel_and_unknown(core):
    r,b=core['req'],core['brand']
    res=r('POST','/automation/resources',actor='service',expect=201,json={'enrollment_approval_ref':'p4-approval','resource_kind':'EMPLOYEE_AGENT','runtime_version':'1.0.0','capabilities':['review'],'idempotency_key':'enroll'})
    rid=res['resource_id'];core['control']('resource',ID=rid)
    r('POST',f'/automation/resources/{rid}/heartbeats',actor=rid,json={'resource_generation':1,'expected_revision':1,'event_id':'hb','runtime_version':'1.0.0','observed_at':now()})
    body={'protocol_version':'1.1-draft.1','message_type':'EXECUTION_REQUEST','source_application':'ops-p4-review','task_id':'synthetic-task','task_type':'review','application_id':'p4-review','brand_id':b,'target_account_ref':'synthetic-account','execution_target':'EMPLOYEE_AGENT','payload_schema_version':'1.0.0','payload_ref':'synthetic-payload','issued_at':now(),'expires_at':(dt.datetime.now(dt.timezone.utc)+dt.timedelta(minutes=10)).isoformat(timespec='microseconds').replace('+00:00','Z'),'idempotency_key':'submit','required_runtime_capabilities':['review'],'required_agent_version':'1.0.0'}
    eid=r('POST','/automation/executions',actor='service',expect=202,json=body)['execution_id']
    assignment=r('POST',f'/automation/resources/{rid}/claims',actor=rid,json={'resource_generation':1,'expected_revision':2,'idempotency_key':'claim'})['assignment']
    state=r('GET',f'/automation/executions/{eid}?brand_id={b}',actor='service')['execution']
    lease={'resource_id':rid,'resource_generation':1,**{k:assignment[k] for k in ('lease_id','fencing_token')}}
    renewed=r('POST',f'/automation/executions/{eid}/lease-renewals',actor=rid,json=lease|{'expected_revision':state['revision'],'idempotency_key':'renew'})
    r('POST',f'/automation/executions/{eid}/cancellations',actor='service',json={'brand_id':b,'expected_revision':renewed['revision'],'reason_code':'operator','idempotency_key':'cancel'})
    core['control']('expire',ID=eid)
    r('POST',f'/automation/executions/{eid}/lease-renewals',actor=rid,expect=503,json=lease|{'expected_revision':renewed['revision']+1,'idempotency_key':'expired'})
    current=r('GET',f'/automation/executions/{eid}?brand_id={b}',actor='service')
    assert current['execution']['dispatch_state']=='OUTCOME_UNKNOWN'
    r('POST',f'/automation/executions/{eid}/reconciliations',actor='service',expect=503,json={'brand_id':b,'expected_revision':current['execution']['revision'],'verified_outcome_ref':'unverified','idempotency_key':'recover'})
    core['control']('proof',ID=eid)
    recovered=r('POST',f'/automation/executions/{eid}/reconciliations',actor='service',json={'brand_id':b,'expected_revision':current['execution']['revision'],'verified_outcome_ref':'outcome-'+eid,'idempotency_key':'recover-verified'})
    assert recovered['dispatch_state']=='CANCELLED'
    closed=r('POST',f'/automation/executions/{eid}/closure-evidence',actor=rid,json=lease|{'expected_revision':recovered['revision'],'idempotency_key':'close','stop_evidence_ref':'stop-'+eid,'cleanup_evidence_ref':'clean-'+eid,'cleanup_state':'VERIFIED'})
    assert closed['closure_state']=='RECEIVED'

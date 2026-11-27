import pytest
from fastapi.testclient import TestClient
from p4.platform import create_app,CoreClient
from p4.agent import Agent
from p4.integration.engine_fixtures import run
from .test_core_integration import now

@pytest.mark.parametrize('tool',['anf','biore','rapido','rituals','columbia'])
def test_six_real_engines_through_core_dispatch(core,tmp_path,tool):
    app=create_app(core['url'],tmp_path/'p4',{'operator':'user'})
    headers={'X-P4-Identity':'operator','Idempotency-Key':'create'}
    with TestClient(app) as http:
        task=http.post('/api/p4/v1/tasks',headers=headers,json={'tool':tool,'brand_id':core['brand'],'shop_id':'synthetic-shop','application_id':'p4-review','operation':'review','standard_sha256':'a'*64}).json()
        tid=task['task_id']
        dispatched=http.post(f'/api/p4/v1/tasks/{tid}/dispatch',headers=headers)
        assert dispatched.status_code==200,dispatched.text
        r=core['req']
        rid=r('POST','/automation/resources',actor='service',expect=201,json={'enrollment_approval_ref':'p4-approval','resource_kind':'EMPLOYEE_AGENT','runtime_version':'1.0.0','capabilities':['review'],'idempotency_key':'enroll'})['resource_id']
        core['control']('resource',ID=rid)
        r('POST',f'/automation/resources/{rid}/heartbeats',actor=rid,json={'resource_generation':1,'expected_revision':1,'event_id':'heartbeat','runtime_version':'1.0.0','observed_at':now()})
        assignment=r('POST',f'/automation/resources/{rid}/claims',actor=rid,json={'resource_generation':1,'expected_revision':2,'idempotency_key':'claim'})['assignment']
        def adapter(t):return {**run(tool),**{k:t[k] for k in ('task_id','tool','standard_sha256')}}
        client=CoreClient(core['url'],rid,mode='local_synthetic')
        service=CoreClient(core['url'],'service',mode='local_synthetic')
        try:final=Agent(app.state.store,service).execute_assignment(assignment,client,adapter)
        finally:client.close();service.close()
        assert final['review_outcome']=='PASS' and final['state']=='COMPLETED'
        saved=http.get(f'/api/p4/v1/tasks/{tid}',headers=headers).json()
        assert saved['result_sha256']==final['result_sha256']
        ex=r('GET',f"/automation/executions/{final['execution_id']}?brand_id={core['brand']}",actor='service')
        assert ex['execution']['dispatch_state']=='EXECUTION_COMPLETED'

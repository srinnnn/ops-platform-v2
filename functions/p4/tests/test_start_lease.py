import pytest
from datetime import datetime, timedelta, timezone
from fastapi.testclient import TestClient
from p4.agent import Agent
from p4.platform import CoreClient, create_app
from p4.tests.test_core_integration import now



@pytest.mark.parametrize('external', [False, True])
def test_expired_running_receipt_must_not_start_tool(core, tmp_path, external):
    app = create_app(core['url'], tmp_path/'platform', {'operator': 'user'})
    with TestClient(app) as api:
        headers = {'X-P4-Identity': 'operator', 'Idempotency-Key': 'review'}
        reply = api.post('/api/p4/v1/tasks', headers=headers, json={
            'tool': 'rapido', 'brand_id': core['brand'], 'shop_id': 'synthetic',
            'application_id': 'p4-review', 'operation': 'review', 'standard_sha256': 'a'*64})
        assert reply.status_code == 201
        tid = reply.json()['task_id']
        assert api.post(f'/api/p4/v1/tasks/{tid}/dispatch', headers=headers).status_code == 200
    r = core['req']
    rid = r('POST', '/automation/resources', actor='service', expect=201, json={
        'enrollment_approval_ref': 'p4-approval', 'resource_kind': 'EMPLOYEE_AGENT',
        'runtime_version': '1.0.0', 'capabilities': ['review'], 'idempotency_key': 'enroll'})['resource_id']
    core['control']('resource', ID=rid)
    r('POST', f'/automation/resources/{rid}/heartbeats', actor=rid, json={
        'resource_generation': 1, 'expected_revision': 1, 'event_id': 'hb',
        'runtime_version': '1.0.0', 'observed_at': now()})
    assignment = r('POST', f'/automation/resources/{rid}/claims', actor=rid, json={
        'resource_generation': 1, 'expected_revision': 2, 'idempotency_key': 'claim'})['assignment']
    core['control']('expire', ID=assignment['execution_id'])
    resource = CoreClient(core['url'], rid, mode='local_synthetic')
    service = CoreClient(core['url'], 'service', mode='local_synthetic')
    agent = Agent(app.state.store, service)
    invoked = []
    def adapter(task):
        invoked.append(True)
        return {**{k: task[k] for k in ('task_id', 'tool', 'standard_sha256')},
                'complete': True, 'outcome': 'PASS', 'details': {}}
    try:
        if external:
            with pytest.raises(ValueError, match='CORE_START_NOT_CONFIRMED'):
                agent.begin_external(assignment, resource)
            started = app.state.store.get(tid)
            current = service.request('GET', f"/automation/executions/{assignment['execution_id']}", params={'brand_id': core['brand']})
            assert current['execution']['dispatch_state'] == 'OUTCOME_UNKNOWN'
            assert started['state'] != 'RUNNING', 'Expired lease became RUNNING locally and can be launched by runtime'
        else:
            with pytest.raises(ValueError, match='CORE_START_NOT_CONFIRMED'):
                agent.execute_assignment(assignment, resource, adapter)
            current = service.request('GET', f"/automation/executions/{assignment['execution_id']}", params={'brand_id': core['brand']})
            assert current['execution']['dispatch_state'] == 'OUTCOME_UNKNOWN'
            assert not invoked, 'Local tool adapter ran after Core accepted only late evidence'
    finally:
        resource.close()
        service.close()


@pytest.mark.parametrize('external', [False, True])
@pytest.mark.parametrize('fault', ['wrong_lease','wrong_task','cancelled','expired','missing_expiry','read_failure'])
def test_unconfirmed_start_never_invokes_adapter(tmp_path, external, fault):
    from p4.platform import Store
    store=Store(tmp_path)
    task=store.create('user','key',{'tool':'rapido','standard_sha256':'a'*64,'brand_id':'brand','application_id':'p4-review'})
    tid=task['task_id']
    assignment={'task_id':tid,'execution_id':'execution','payload_ref':tid,'brand_id':'brand','application_id':'p4-review','lease_id':'lease'}
    store.update({**task,'state':'QUEUED','execution_id':'execution'},task['revision'])
    class Events:
        def request(self,*args,**kwargs):return {'receipt_id':'accepted'}
    class Reader:
        def request(self,*args,**kwargs):
            if fault=='read_failure':raise TimeoutError('read unavailable')
            ex={'execution_id':'execution','task_id':tid,'source_application':'ops-p4-review','dispatch_state':'RUNNING'}
            response={'execution':ex,'lease_id':'lease','lease_expires_at':(datetime.now(timezone.utc)+timedelta(minutes=1)).isoformat()}
            if fault=='wrong_lease':response['lease_id']='other'
            if fault=='wrong_task':ex['task_id']='other'
            if fault=='cancelled':ex['dispatch_state']='CANCEL_REQUESTED'
            if fault=='expired':response['lease_expires_at']=(datetime.now(timezone.utc)-timedelta(seconds=1)).isoformat()
            if fault=='missing_expiry':response.pop('lease_expires_at')
            return response
    called=[]
    agent=Agent(store,Reader())
    with pytest.raises((ValueError,TimeoutError)):
        if external:agent.begin_external(assignment,Events())
        else:agent.execute_assignment(assignment,Events(),lambda task:called.append(True))
    assert not called
    assert store.get(tid)['state']=='UNKNOWN'


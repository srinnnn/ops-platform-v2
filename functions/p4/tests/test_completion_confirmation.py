import json
from datetime import datetime, timedelta, timezone
import pytest
from fastapi.testclient import TestClient
from p4.agent import Agent
from p4.platform import CoreClient, Store, create_app
from .test_core_integration import now


@pytest.mark.parametrize('external', [False, True])
@pytest.mark.parametrize('expire_at', ['UPLOAD_PENDING', 'EXECUTION_COMPLETED'])
def test_late_event_receipt_does_not_complete_p4(core, tmp_path, external, expire_at):
    app = create_app(core['url'], tmp_path/'p4', {'operator': 'user'})
    with TestClient(app) as api:
        headers = {'X-P4-Identity': 'operator', 'Idempotency-Key': 'task'}
        task = api.post('/api/p4/v1/tasks', headers=headers, json={
            'tool': 'rapido', 'brand_id': core['brand'], 'shop_id': 'synthetic',
            'application_id': 'p4-review', 'operation': 'review', 'standard_sha256': 'a'*64}).json()
        tid = task['task_id']
        response = api.post(f'/api/p4/v1/tasks/{tid}/dispatch', headers=headers)
        assert response.status_code == 200, response.text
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
    resource = CoreClient(core['url'], rid, mode='local_synthetic')
    service = CoreClient(core['url'], 'service', mode='local_synthetic')
    receipts = []
    class LateClient:
        def request(self, method, path, **kw):
            if kw.get('json', {}).get('status') == expire_at:
                core['control']('expire', ID=assignment['execution_id'])
            receipt = resource.request(method, path, **kw)
            receipts.append(receipt)
            return receipt
    agent = Agent(app.state.store, service)
    def result(task):
        return {**{k: task[k] for k in ('task_id', 'tool', 'standard_sha256')},
                'complete': True, 'outcome': 'PASS', 'details': {}}
    try:
        with pytest.raises(ValueError, match='CORE_COMPLETION_NOT_CONFIRMED'):
            if external:
                agent.begin_external(assignment, LateClient())
                agent.accept(tid, result(app.state.store.get(tid)))
                agent.finalize_external(tid, LateClient())
            else:
                agent.execute_assignment(assignment, LateClient(), result)
        final = app.state.store.get(tid)
        assert final['state'] == 'UNKNOWN' and final['review_outcome'] == 'UNKNOWN'
        assert final['observed_outcome'] == 'PASS'
        assert json.loads((app.state.store.root/final['local_result']).read_bytes())['outcome'] == 'PASS'
        assert receipts[-1]['receipt_id']  # Actual successful Core receipt, not a mocked error.
        current = service.request('GET', f"/automation/executions/{assignment['execution_id']}", params={'brand_id': core['brand']})
        assert current['execution']['dispatch_state'] == 'OUTCOME_UNKNOWN'
        with pytest.raises(ValueError, match='RECONCILIATION' if external else 'ASSIGNMENT_BINDING_MISMATCH'):
            agent.finalize_external(tid, LateClient()) if external else agent.execute_assignment(assignment, LateClient(), result)
    finally:
        resource.close()
        service.close()


@pytest.mark.parametrize('external', [False, True])
@pytest.mark.parametrize('fault', ['state', 'result_ref', 'task', 'execution', 'source', 'timeout', 'missing_reader'])
def test_unconfirmed_readback_preserves_unknown_and_local_result(tmp_path, external, fault):
    store = Store(tmp_path)
    task = store.create('user', 'task', {'tool': 'rapido', 'brand_id': 'brand',
        'application_id': 'p4-review', 'standard_sha256': 'a'*64})
    tid = task['task_id']
    assignment = {'task_id': tid, 'execution_id': 'execution', 'payload_ref': tid, 'lease_id': 'lease',
                  'brand_id': 'brand', 'application_id': 'p4-review'}
    store.update({**task, 'state': 'QUEUED', 'execution_id': 'execution'}, task['revision'])
    calls = []
    class Reports:
        def request(self, method, path, **kw):
            assert method == 'POST' and path.endswith('/events')
            calls.append(kw['json']['status'])
            return {'receipt_id': 'accepted'}
    class Reader:
        def request(self, method, path, **kw):
            assert method == 'GET' and path == '/automation/executions/execution'
            assert kw['params'] == {'brand_id': 'brand'}
            if len(calls)==1:
                return {'execution': {'execution_id':'execution','task_id':tid,'source_application':'ops-p4-review','dispatch_state':'RUNNING'},'lease_id':'lease','lease_expires_at':(datetime.now(timezone.utc)+timedelta(minutes=1)).isoformat()}
            if fault == 'timeout':
                raise TimeoutError('readback lost')
            execution = {'execution_id': 'execution', 'task_id': tid,
                         'source_application': 'ops-p4-review', 'dispatch_state': 'EXECUTION_COMPLETED'}
            result = {'execution': execution, 'result_ref': tid}
            if fault == 'result_ref': result['result_ref'] = 'other-result'
            else:
                key = {'state': 'dispatch_state', 'task': 'task_id',
                       'execution': 'execution_id', 'source': 'source_application'}[fault]
                execution[key] = 'OUTCOME_UNKNOWN' if fault == 'state' else 'other'
            return result
    agent = Agent(store, None if fault == 'missing_reader' else Reader())
    def result(task):
        return {**{k: task[k] for k in ('task_id', 'tool', 'standard_sha256')},
                'complete': True, 'outcome': 'PASS', 'details': {}}
    expected = TimeoutError if fault == 'timeout' else ValueError
    with pytest.raises(expected):
        if external:
            agent.begin_external(assignment, Reports())
            agent.accept(tid, result(store.get(tid)))
            agent.finalize_external(tid, Reports())
        else:
            agent.execute_assignment(assignment, Reports(), result)
    final = store.get(tid)
    assert final['state'] == 'UNKNOWN' and final['review_outcome'] == 'UNKNOWN'
    assert 'audit_receipt' not in final
    if fault == 'missing_reader':
        assert not final.get('local_result')
    else:
        assert final['observed_outcome'] == 'PASS'
        assert json.loads((store.root/final['local_result']).read_bytes())['outcome'] == 'PASS'
    assert calls == (['RUNNING'] if fault == 'missing_reader' else ['RUNNING', 'UPLOAD_PENDING', 'VALIDATING', 'EXECUTION_COMPLETED'])

from datetime import datetime, timedelta, timezone
import json
import struct
import subprocess
import sys

import pytest

from p4.agent import Agent
from p4.native_host import handle
from p4.platform import Store


@pytest.mark.parametrize('fault', ['expired', 'cancelled', 'wrong_lease', 'wrong_task',
                                   'unavailable', 'missing_reader', 'interrupted'])
def test_bound_extension_context_requires_current_execution(tmp_path, fault):
    store = Store(tmp_path)
    task = store.create('user', 'key', {'tool': 'rapido', 'brand_id': 'brand',
                        'application_id': 'p4-review', 'standard_sha256': 'a' * 64})
    tid = task['task_id']
    assignment = {'task_id': tid, 'execution_id': 'execution', 'lease_id': 'lease'}
    store.update({**task, 'state': 'RUNNING', 'execution_id': 'execution',
                  'assignment': assignment}, task['revision'])
    class Reader:
        def request(self, method, path, **kwargs):
            assert method == 'GET' and kwargs['params'] == {'brand_id': 'brand'}
            if fault == 'unavailable': raise TimeoutError('core unavailable')
            execution = {'execution_id': 'execution', 'task_id': tid,
                         'source_application': 'ops-p4-review', 'dispatch_state': 'RUNNING'}
            expires = datetime.now(timezone.utc) + timedelta(minutes=1)
            if fault == 'expired': expires = datetime.now(timezone.utc) - timedelta(seconds=1)
            if fault == 'cancelled': execution['dispatch_state'] = 'CANCEL_REQUESTED'
            if fault == 'wrong_task': execution['task_id'] = 'other'
            if fault == 'interrupted':
                current = store.get(tid)
                store.update({**current, 'state': 'UNKNOWN'}, current['revision'])
            return {'execution': execution, 'lease_id': 'other' if fault == 'wrong_lease' else 'lease',
                    'lease_expires_at': expires.isoformat()}
    agent = Agent(store, None if fault == 'missing_reader' else Reader())
    with pytest.raises((ValueError, TimeoutError)):
        handle(agent, {'op': 'context', 'task_id': tid}, allowed_tool='rapido')


def test_bound_extension_context_accepts_matching_current_execution(tmp_path):
    store = Store(tmp_path)
    task = store.create('user', 'key', {'tool': 'rapido', 'brand_id': 'brand',
                        'application_id': 'p4-review', 'standard_sha256': 'a' * 64})
    tid = task['task_id']
    store.update({**task, 'state': 'RUNNING', 'execution_id': 'execution',
                  'assignment': {'task_id': tid, 'execution_id': 'execution', 'lease_id': 'lease'}}, task['revision'])
    class Reader:
        def request(self, *args, **kwargs):
            return {'execution': {'execution_id': 'execution', 'task_id': tid,
                    'source_application': 'ops-p4-review', 'dispatch_state': 'RUNNING'},
                    'lease_id': 'lease', 'lease_expires_at': (datetime.now(timezone.utc) + timedelta(minutes=1)).isoformat()}
    result = handle(Agent(store, Reader()), {'op': 'context', 'task_id': tid}, allowed_tool='rapido')
    assert result == {'task_id': tid, 'tool': 'rapido', 'standard_sha256': 'a' * 64}


@pytest.mark.parametrize('tool', ['rapido', 'rituals', 'columbia'])
@pytest.mark.parametrize('fault', ['expired', 'cancelled', 'unavailable'])
def test_late_result_is_rejected_if_core_execution_not_current(tmp_path, tool, fault):
    store = Store(tmp_path)
    task = store.create('user', 'key', {'tool': tool, 'brand_id': 'brand',
                        'application_id': 'p4-review', 'standard_sha256': 'a' * 64})
    tid = task['task_id']
    assignment = {'task_id': tid, 'execution_id': 'execution', 'lease_id': 'lease'}
    store.update({**task, 'state': 'RUNNING', 'execution_id': 'execution',
                  'assignment': assignment}, task['revision'])
    class Reader:
        def request(self, *args, **kwargs):
            if fault == 'unavailable': raise TimeoutError('core unavailable')
            return {'execution': {'execution_id': 'execution', 'task_id': tid,
                    'source_application': 'ops-p4-review',
                    'dispatch_state': 'CANCEL_REQUESTED' if fault == 'cancelled' else 'RUNNING'},
                    'lease_id': 'lease', 'lease_expires_at': (datetime.now(timezone.utc) +
                    timedelta(seconds=-1 if fault == 'expired' else 60)).isoformat()}
    result = {'task_id': tid, 'tool': tool, 'standard_sha256': 'a' * 64,
              'complete': True, 'outcome': 'PASS', 'details': {}}
    with pytest.raises((ValueError, TimeoutError)):
        handle(Agent(store, Reader()), {'op':'result', 'task_id':tid, 'result':result}, allowed_tool=tool)
    assert store.get(tid)['state'] == 'UNKNOWN'
    assert not (tmp_path / (tid + '.result.json')).exists()


def test_saved_receipt_can_be_read_back_without_accepting_a_new_result(tmp_path):
    store=Store(tmp_path)
    task=store.create('user','key',{'tool':'rapido','brand_id':'brand',
                      'application_id':'p4-review','standard_sha256':'a'*64})
    tid=task['task_id']
    store.update({**task,'state':'RUNNING','execution_id':'execution',
                  'assignment':{'task_id':tid,'execution_id':'execution','lease_id':'lease'}},task['revision'])
    class Reader:
        available=True
        def request(self,*args,**kwargs):
            if not self.available:raise TimeoutError('core offline')
            return {'execution':{'execution_id':'execution','task_id':tid,
                    'source_application':'ops-p4-review','dispatch_state':'RUNNING'},
                    'lease_id':'lease','lease_expires_at':(datetime.now(timezone.utc)+timedelta(minutes=1)).isoformat()}
    reader=Reader();agent=Agent(store,reader)
    result={'task_id':tid,'tool':'rapido','standard_sha256':'a'*64,
            'complete':True,'outcome':'PASS','details':{}}
    message={'op':'result','task_id':tid,'result':result}
    assert handle(agent,message,'rapido')['state']=='RESULT_SAVED'
    reader.available=False
    assert handle(agent,message,'rapido')['state']=='RESULT_SAVED'
    changed={**result,'outcome':'FAIL'}
    with pytest.raises(ValueError,match='RESULT_NOT_EXPECTED'):
        handle(agent,{**message,'result':changed},'rapido')
    assert store.get(tid)['state']=='RESULT_SAVED'


def test_native_process_rejects_expired_core_execution(core, tmp_path):
    from fastapi.testclient import TestClient
    from p4.platform import CoreClient, create_app
    from p4.tests.test_core_integration import now
    root = tmp_path/'platform'
    app = create_app(core['url'], root, {'operator':'user'})
    with TestClient(app) as api:
        headers = {'X-P4-Identity':'operator', 'Idempotency-Key':'native-expired'}
        task = api.post('/api/p4/v1/tasks', headers=headers, json={
            'tool':'rapido', 'brand_id':core['brand'], 'shop_id':'synthetic',
            'application_id':'p4-review', 'operation':'review', 'standard_sha256':'a'*64}).json()
        tid = task['task_id']
        assert api.post(f'/api/p4/v1/tasks/{tid}/dispatch', headers=headers).status_code == 200
    r = core['req']
    rid = r('POST','/automation/resources', actor='service', expect=201, json={
        'enrollment_approval_ref':'p4-approval','resource_kind':'EMPLOYEE_AGENT',
        'runtime_version':'1.0.0','capabilities':['review'],'idempotency_key':'enroll'})['resource_id']
    core['control']('resource', ID=rid)
    r('POST',f'/automation/resources/{rid}/heartbeats',actor=rid,json={
        'resource_generation':1,'expected_revision':1,'event_id':'hb',
        'runtime_version':'1.0.0','observed_at':now()})
    assignment = r('POST',f'/automation/resources/{rid}/claims',actor=rid,json={
        'resource_generation':1,'expected_revision':2,'idempotency_key':'claim'})['assignment']
    resource = CoreClient(core['url'],rid,mode='local_synthetic')
    service = CoreClient(core['url'],'service',mode='local_synthetic')
    try:
        Agent(app.state.store,service).begin_external(assignment,resource)
        core['control']('expire', ID=assignment['execution_id'])
        origin='chrome-extension://'+'a'*32+'/'
        cfg=tmp_path/'native.json'
        cfg.write_text(json.dumps({'mode':'local_synthetic','core_url':core['url'],
                                   'root':str(root),'origins':{origin:'rapido'}}))
        raw=json.dumps({'op':'context','task_id':tid}).encode()
        proc=subprocess.run([sys.executable,'-m','p4.native_host','--config',str(cfg),origin],
                            input=struct.pack('<I',len(raw))+raw,capture_output=True,timeout=15,check=True)
        length=struct.unpack('<I',proc.stdout[:4])[0]
        reply=json.loads(proc.stdout[4:4+length])
        assert reply['ok'] is False and reply['error']=='CORE_START_NOT_CONFIRMED'
        assert app.state.store.get(tid)['state']=='UNKNOWN'
    finally:
        resource.close()
        service.close()

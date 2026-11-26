import time,threading
from queue import SimpleQueue
import pytest
from fastapi.testclient import TestClient
from p4.platform import create_app
from p4.runtime import LocalRuntime,LeasedClient

@pytest.mark.parametrize('cancel',[False,True])
def test_runtime_renews_and_stops_accepting_results_after_cancel(core,tmp_path,cancel,monkeypatch):
    control_lock=threading.Lock()
    original_renew=LeasedClient.renew
    def serialized_renew(client):
        with control_lock:return original_renew(client)
    monkeypatch.setattr(LeasedClient,'renew',serialized_renew)
    root=tmp_path/'p4';app=create_app(core['url'],root,{'operator':'user'})
    with TestClient(app) as api:
        headers={'X-P4-Identity':'operator','Idempotency-Key':'task'}
        task=api.post('/api/p4/v1/tasks',headers=headers,json={'tool':'rapido','brand_id':core['brand'],'shop_id':'synthetic','application_id':'p4-review','operation':'review','standard_sha256':'a'*64}).json()
        task=api.post('/api/p4/v1/tasks/'+task['task_id']+'/dispatch',headers=headers).json()
    r=core['req']
    rid=r('POST','/automation/resources',actor='service',expect=201,json={'enrollment_approval_ref':'p4-approval','resource_kind':'EMPLOYEE_AGENT','runtime_version':'1.0.0','capabilities':['review'],'idempotency_key':'enroll'})['resource_id']
    core['control']('resource',ID=rid)
    runtime=LocalRuntime({'mode':'local_synthetic','core_url':core['url'],'root':str(root),'resource_identity':rid,'resource_id':rid,'tools':{'rapido':{'launch_url':'chrome-extension://'+'a'*32+'/price-page.html'}}})
    runtime.RENEW_INTERVAL=.2
    def launched(info):
        if cancel:
            with control_lock:
                ex=r('GET',f"/automation/executions/{task['execution_id']}?brand_id={core['brand']}",actor='service')['execution']
                r('POST',f"/automation/executions/{task['execution_id']}/cancellations",actor='service',json={'brand_id':core['brand'],'expected_revision':ex['revision'],'reason_code':'operator','idempotency_key':'cancel'})
        deadline=time.monotonic()+5
        while time.monotonic()<deadline:
            current=runtime.store.get(task['task_id'])
            if cancel and current['state']=='UNKNOWN':break
            resource=r('GET','/automation/resources/'+rid,actor=rid)
            if not cancel and resource['revision']>3:break
            time.sleep(.05)
        else:pytest.fail('renewal thread did not update observed state')
        result={**{k:task[k] for k in ('task_id','tool','standard_sha256')},'complete':True,'outcome':'PASS','details':{}}
        if cancel:
            with pytest.raises(ValueError,match='RESULT_NOT_EXPECTED'):runtime.agent.accept(task['task_id'],result)
        else:runtime.agent.accept(task['task_id'],result)
    mailbox=SimpleQueue();launch_errors=[]
    def consume_launch():
        try:launched(mailbox.get(timeout=10))
        except BaseException as error:launch_errors.append(error)
    worker=threading.Thread(target=consume_launch,daemon=True);worker.start()
    try:
        if cancel:
            with pytest.raises(RuntimeError):runtime.run_once(launch_mailbox=mailbox,external_timeout=10)
            assert runtime.store.get(task['task_id'])['state']=='UNKNOWN'
        else:assert runtime.run_once(launch_mailbox=mailbox,external_timeout=10)['state']=='COMPLETED'
    finally:
        worker.join(timeout=10);runtime.close()
    assert not worker.is_alive() and not launch_errors,launch_errors

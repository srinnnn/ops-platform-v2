import pytest
from p4.platform import Store,CoreClient
from p4.audit import publish_result

@pytest.mark.parametrize('outcome,status',[('PASS','success'),('FAIL','success'),('UNKNOWN','partial')])
def test_uncertain_audit_reply_replays_exact_event(core,tmp_path,outcome,status):
    store=Store(tmp_path)
    task=store.create('user','audit',{'brand_id':core['brand'],'application_id':'p4-review','tool':'rapido'})
    task=store.update({**task,'state':'COMPLETED','review_outcome':outcome},task['revision'])
    client=CoreClient(core['url'],'service',mode='local_synthetic')
    class LostAck:
        def request(self,method,path,**kw):
            result=client.request(method,path,**kw)
            if path=='/audit-events':raise TimeoutError('response lost after persistence')
            return result
    try:
        with pytest.raises(TimeoutError):publish_result(store,task['task_id'],LostAck())
        assert store.get(task['task_id'])['audit_pending']['task_id']==task['task_id']
        final=publish_result(store,task['task_id'],client)
        assert final['audit_pending']['status']==status
        assert final['audit_pending']['event_type']==('review.result.difference' if outcome=='FAIL' else 'review.result')
        assert final['audit_pending']['duration_ms'] is None
        assert final['audit_receipt']['duplicate'] is True
        assert publish_result(store,task['task_id'],client)==final
    finally:client.close()

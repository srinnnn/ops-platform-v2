import pytest
from p4.agent import Agent
from p4.platform import Store

def test_lost_core_completion_ack_requires_reconciliation(tmp_path):
    store=Store(tmp_path);agent=Agent(store)
    task=store.create('user','task',{'tool':'rapido','standard_sha256':'a'*64})
    task=store.update({**task,'state':'RUNNING','execution_id':'execution','assignment':{'execution_id':'execution'}},task['revision'])
    task=agent.accept(task['task_id'],{**{k:task[k] for k in ('task_id','tool','standard_sha256')},'complete':True,'outcome':'PASS','details':{}})
    store.update({**task,'state':'UNKNOWN','review_outcome':'UNKNOWN'},task['revision'])
    class NoCalls:
        def request(self,*a,**k):pytest.fail('uncertain completion must not replay events')
    with pytest.raises(ValueError,match='RECONCILIATION'):
        agent.finalize_external(task['task_id'],NoCalls())
    assert store.get(task['task_id'])['state']=='UNKNOWN'

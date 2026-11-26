import pytest
from p4.platform import Store
from p4.agent import Agent
from p4.native_host import handle

@pytest.mark.parametrize('state,remote,ref,released',[
    ('UNKNOWN','EXECUTION_COMPLETED','same',False),
    ('RUNNING','RUNNING','same',False),
    ('COMPLETED','EXECUTION_COMPLETED','same',True),
    ('COMPLETED','OUTCOME_UNKNOWN','same',False),
    ('COMPLETED','EXECUTION_COMPLETED','other',False),
])
def test_binding_release_needs_local_and_core_completion(tmp_path,state,remote,ref,released):
    store=Store(tmp_path);task=store.create('user','key',{'tool':'rapido','brand_id':'brand'})
    tid=task['task_id'];store.update({**task,'state':state,'execution_id':'execution'},task['revision'])
    class Reader:
        def request(self,*args,**kwargs):
            return {'execution':{'execution_id':'execution','task_id':tid,'source_application':'ops-p4-review','dispatch_state':remote},'result_ref':tid if ref=='same' else ref}
    result=handle(Agent(store,Reader()),{'op':'binding_status','task_id':tid},'rapido')
    assert result=={'task_id':tid,'released':released}
    with pytest.raises(ValueError,match='TOOL_ORIGIN_MISMATCH'):
        handle(Agent(store,Reader()),{'op':'binding_status','task_id':tid},'columbia')

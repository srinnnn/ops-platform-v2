import io,json,struct
import pytest
from p4.platform import Store,digest
from p4.agent import Agent
from p4.native_host import serve
from p4.integration.engine_fixtures import run

@pytest.mark.parametrize('tool',['anf','biore','rapido','rituals','columbia'])
@pytest.mark.parametrize('mode',['pass','mismatch','incomplete'])
def test_original_engine_to_durable_result(tmp_path,tool,mode):
    store=Store(tmp_path);agent=Agent(store)
    task=store.create('user','task',{'tool':tool,'standard_sha256':'a'*64,'brand_id':'synthetic-brand','application_id':'p4-review','shop_id':'synthetic-shop','operation':'review'})
    result=run(tool,mismatch=mode=='mismatch',incomplete=mode=='incomplete')
    assert result['outcome']=={'pass':'PASS','mismatch':'FAIL','incomplete':'UNKNOWN'}[mode],result
    bound={**result,**{k:task[k] for k in ('task_id','tool','standard_sha256')}}
    if tool in ('anf','biore'):
        final=agent.start(task['task_id'],lambda _:bound)
    else:
        store.update({**task,'state':'RUNNING'},task['revision'])
        message=json.dumps({'op':'result','task_id':task['task_id'],'result':bound}).encode()
        out=io.BytesIO();serve(agent,io.BytesIO(struct.pack('<I',len(message))+message),out)
        reply=json.loads(out.getvalue()[4:]);assert reply['ok'],reply
        assert reply['result']['persisted'] is True
        final=store.get(task['task_id'])
    assert final['review_outcome']==result['outcome']
    assert final['result_sha256']==digest(bound)
    assert json.loads((tmp_path/final['local_result']).read_bytes())==bound
    with pytest.raises(ValueError):agent.start(task['task_id'],lambda _:bound)

def test_spoofed_result_and_disconnect_never_succeed(tmp_path):
    store=Store(tmp_path);a=Agent(store)
    t=store.create('user','one',{'tool':'biore','standard_sha256':'a'*64})
    def bad(task):return {'task_id':task['task_id'],'tool':'rituals','standard_sha256':'a'*64,'complete':True,'outcome':'PASS','details':{}}
    with pytest.raises(ValueError):a.start(t['task_id'],bad)
    assert store.get(t['task_id'])['state']=='UNKNOWN'

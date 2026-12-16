"""The client wire parser remains equivalent to the original strict service models."""
import ast
from copy import deepcopy
import http.client
import json
from pathlib import Path
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
import time

import httpx
import pytest

from p4.bape_stop_protocol import execution_scope, ProtocolError, StopReceiptState, CollectionReceiptState
from p4.bape_stop_receipts import Execution, ReceiptRequest
from p4.bape_client_runtime import serve_bape_client
from p4.tests.test_bape_client_runtime import SCOPE,TID,TOKEN,PREFIX,contract,runtime


def cases():
    result=[dict(SCOPE),{**SCOPE,'extra':'not allowed'}]
    for field in SCOPE:
        for value in (None,True,False,0,-1,1.0,'',[],{},'x\n','中文','a'*128,'a'*129,'a'*63,'a'*64,'A'*64,'a'*64+'\n'):
            result.append({**SCOPE,field:value})
    result.extend([[],None,'text',{k:v for k,v in SCOPE.items() if k!='lease_id'}])
    return result


@pytest.mark.parametrize('receipt',[False,True])
def test_json_wire_scope_matches_original_strict_pydantic_for_every_field(receipt):
    model=ReceiptRequest if receipt else Execution
    for value in cases():
        raw={**value,'local_run_id':TID} if receipt and isinstance(value,dict) else value
        try:expected=model.model_validate(raw).model_dump()
        except ValueError:
            with pytest.raises(ProtocolError):execution_scope(raw,receipt=receipt)
        else:assert execution_scope(raw,receipt=receipt)==expected
    if receipt:
        for invalid in (True,1,None,'z'*32,'a'*31,'a'*33):
            raw={**SCOPE,'local_run_id':invalid}
            with pytest.raises(ValueError):model.model_validate(raw)
            with pytest.raises(ProtocolError):execution_scope(raw,receipt=True)


def test_shared_receipt_state_machine_matches_original_accepted_source():
    """One shared implementation; mechanically prevent signature/closure drift."""
    root=Path(__file__).resolve().parents[3]
    old=subprocess.check_output(['git','-C',str(root),'show','25d6fed:functions/p4/bape_stop_receipts.py']).decode()
    new=(root/'functions/p4/bape_stop_protocol.py').read_text(encoding='utf8')
    def methods(source,name):
        node=next(n for n in ast.parse(source).body if getattr(n,'name',None)==name)
        return {n.name:n for n in node.body if isinstance(n,ast.FunctionDef)}
    # Only the embedded raw collector may select a distinct signed failure version.
    assert StopReceiptState.proof_version == CollectionReceiptState.proof_version == "P4_STOP_V1"
    class Normalize(ast.NodeTransformer):
        def visit_Attribute(self,node):
            if node.attr == "proof_version" and isinstance(node.value,ast.Name) and node.value.id == "self":
                return ast.Constant("P4_STOP_V1")
            return self.generic_visit(node)

        def visit_Call(self,node):
            node=self.generic_visit(node)
            if isinstance(node.func,ast.Name) and node.func.id=='_scope':
                return ast.Call(func=ast.Name(id='SCOPE',ctx=ast.Load()),args=[node.args[1],ast.Constant(node.args[0].id=='ReceiptRequest')],keywords=[])
            if isinstance(node.func,ast.Attribute) and node.func.attr=='validate_scope':
                return ast.Call(func=ast.Name(id='SCOPE',ctx=ast.Load()),args=[node.args[0],ast.Constant(bool(node.keywords))],keywords=[])
            if isinstance(node.func,ast.Name) and node.func.id=='HTTPException' or isinstance(node.func,ast.Attribute) and node.func.attr=='error':
                node.func=ast.Name(id='ERROR',ctx=ast.Load())
            return node
    def normalized(node):return ast.dump(Normalize().visit(deepcopy(node)),include_attributes=False)
    before=methods(old,'BapeStopReceipts');after=methods(new,'StopReceiptState')
    for name in ('__init__','_path','_read','_saved_receipt','begin','receipt'):
        assert normalized(before[name])==normalized(after[name]),name
    before=methods(old,'BapeCollectionStopReceipts');after=methods(new,'CollectionReceiptState')
    for name in ('bind_collection','close_run'):assert normalized(before[name])==normalized(after[name]),name
    service=(root/'functions/p4/bape_stop_receipts.py').read_text(encoding='utf8')
    assert normalized(methods(old,'BapeStopReceipts')['started'])==normalized(methods(service,'BapeStopReceipts')['started'])


@pytest.mark.parametrize('mutation,status',[
    ({'headers':{}},403),({'headers':{'Authorization':'Bearer wrong'}},403),
    ({'headers':{'Authorization':'Bearer '+TOKEN,'Origin':'https://invalid.test'}},403),
    ({'query':'?unexpected=yes'},403),({'query':'?'},403),
    ({'body':{**SCOPE,'local_run_id':TID}},404),
])
def test_real_loopback_security_never_opens_browser(tmp_path,mutation,status):
    value=runtime(tmp_path)
    with serve_bape_client(value,TOKEN) as origin,httpx.Client(base_url=origin,trust_env=False) as client:
        headers=mutation.get('headers',{'Authorization':'Bearer '+TOKEN})
        if 'body' in mutation:reply=client.post(PREFIX+'/p4-stop-receipts',json=mutation['body'],headers=headers)
        else:reply=client.get(PREFIX+'/status'+mutation.get('query',''),headers=headers)
        assert reply.status_code==status
        assert not value.backend.calls
    assert value.closed


def test_real_loopback_body_framing_scope_and_unknown_are_bounded(tmp_path):
    contract(tmp_path);value=runtime(tmp_path)
    with serve_bape_client(value,TOKEN) as origin,httpx.Client(base_url=origin,trust_env=False) as client:
        headers={'Authorization':'Bearer '+TOKEN,'Idempotency-Key':TID}
        assert client.post(PREFIX+'/captures',content=b'x'*4097,headers=headers).status_code==413
        for bad in ({**SCOPE,'resource_generation':True},{**SCOPE,'fencing_token':2.0},{**SCOPE,'extra':'field'}):
            assert client.post(PREFIX+'/captures',json={'task_id':TID,'p4_execution':bad},headers=headers).status_code==409
        assert client.post(PREFIX+'/captures',json={'task_id':TID,'p4_execution':SCOPE},headers={'Authorization':'Bearer '+TOKEN}).status_code==409
        for fields in [('Content-Length','10'),('Transfer-Encoding','chunked')]:
            connection=http.client.HTTPConnection('127.0.0.1',int(origin.rsplit(':',1)[1]),timeout=5)
            connection.putrequest('POST',PREFIX+'/captures');connection.putheader('Authorization','Bearer '+TOKEN)
            connection.putheader('Content-Length','2');connection.putheader(*fields);connection.endheaders(b'{}')
            assert connection.getresponse().status==413;connection.close()
        assert not value.backend.calls
        assert client.post(PREFIX+'/captures',json={'task_id':TID,'p4_execution':SCOPE},headers=headers).status_code==200
        # The original collector is not complete yet: no early signed closure.
        reply=client.post(PREFIX+'/p4-stop-receipts',json={**SCOPE,'local_run_id':TID},headers=headers)
        assert reply.status_code==409
        assert value.backend.context is not None
    assert value.closed and value.backend.context is None


def test_server_exit_waits_for_active_handler_before_closing_runtime(tmp_path):
    value=runtime(tmp_path);entered=threading.Event();release=threading.Event();closed=threading.Event();errors=[]
    def blocked():
        entered.set()
        if not release.wait(5):raise ValueError('synthetic operation did not finish')
        return {}
    value.contract=blocked
    context=serve_bape_client(value,TOKEN);origin=context.__enter__()
    def request():
        try:
            with httpx.Client(base_url=origin,trust_env=False) as client:
                assert client.get(PREFIX+'/status',headers={'Authorization':'Bearer '+TOKEN}).status_code==200
        except Exception as e:errors.append(e)
    def close():
        try:context.__exit__(None,None,None)
        except Exception as e:errors.append(e)
        finally:closed.set()
    caller=threading.Thread(target=request);caller.start();assert entered.wait(5)
    closer=threading.Thread(target=close);closer.start()
    try:
        assert not closed.wait(.1) and not value.closed
    finally:
        release.set();caller.join(5);closer.join(5)
    assert not caller.is_alive() and not closer.is_alive() and not errors
    assert value.closed


def test_concurrent_stop_requests_share_one_closed_signed_receipt(tmp_path):
    contract(tmp_path);value=runtime(tmp_path)
    with serve_bape_client(value,TOKEN) as origin,httpx.Client(base_url=origin,trust_env=False) as client:
        headers={'Authorization':'Bearer '+TOKEN,'Idempotency-Key':TID}
        client.post(PREFIX+'/captures',json={'task_id':TID,'p4_execution':SCOPE},headers=headers).raise_for_status()
        assert client.get(PREFIX+'/captures/'+TID,headers=headers).json()['phase']=='COMPLETE'
        def stop():return client.post(PREFIX+'/p4-stop-receipts',json={**SCOPE,'local_run_id':TID},headers=headers)
        with ThreadPoolExecutor(max_workers=8) as pool:replies=list(pool.map(lambda _:stop(),range(16)))
        assert all(reply.status_code in (200,409) for reply in replies)
        for _ in range(100):
            final=stop()
            if final.status_code==200:break
            assert final.status_code==409;time.sleep(.01)
        else:pytest.fail('no completed stop receipt')
        for reply in replies:
            if reply.status_code==200:assert reply.json()==final.json()
        assert value.backend.calls.count('close')==1


def test_server_thread_start_failure_closes_socket_and_runtime(tmp_path,monkeypatch):
    value=runtime(tmp_path);original=threading.Thread.start;calls=[]
    def start(thread):
        calls.append(thread)
        if len(calls)==1:raise RuntimeError('synthetic thread start failure')
        return original(thread)
    monkeypatch.setattr(threading.Thread,'start',start)
    with pytest.raises(RuntimeError,match='synthetic thread start failure'):
        with serve_bape_client(value,TOKEN):pytest.fail('failed server yielded an origin')
    assert value.closed and value.backend.context is None

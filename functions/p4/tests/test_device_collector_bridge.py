import base64
import hashlib
import io
import json
import struct
from types import SimpleNamespace

import httpx
import pytest

from p4.brand_capture_bridge import BrandCaptureBridge
from p4.native_host import DeviceCollectorProxy, MAX, handle, serve
from p4.pilot_worker import BrandCollectorWorker, run_brand_assignment
from p4.platform import digest
from p4.runtime import CollectorSession
from p4.web_device_worker import ExecutionReconciliationRequired

A = {'task_id':'task-1','execution_id':'exec-1','lease_id':'lease-1','fencing_token':2,
     'brand_id':'brand-1','application_id':'p4-rapido-review','payload_ref':'task-1',
     'execution_target':'EMPLOYEE_AGENT'}
CONTEXT = {'task_id':'task-1','execution_id':'exec-1','tool':'rapido','brand_id':'brand-1',
           'application_id':'p4-rapido-review','operation':'price','standard_sha256':'a'*64,
           'standard_files':[]}


def test_native_live_bridge_chunks_and_lease_fence(tmp_path):
    current = [True]
    captures = []
    def lease():
        if not current[0]: raise ValueError('LEASE_REVOKED')
    def remote(request):
        assert request.headers['X-P4-Lease-Id'] == A['lease_id']
        assert request.headers['X-P4-Fencing-Token'] == '2'
        if request.url.path.endswith('/collector-context'):
            return httpx.Response(200,json=CONTEXT)
        assert request.url.path.endswith('/collector-captures')
        packet = json.loads(request.content)
        captures.append(packet)
        assert 'outcome' not in packet and 'result' not in packet
        result = {'outcome':'FAIL','complete':True,'rows':'y'*1200000}
        return httpx.Response(200,json={**CONTEXT,'capture_sha256':digest(packet),'result':result,
              'review_result':{'producer':'FUNCTIONS','result_sha256':digest(result),
               'standard_sha256':'a'*64,'capture_sha256':digest(packet)}})
    with httpx.Client(transport=httpx.MockTransport(remote),base_url='https://gateway.invalid') as remote_client:
        bridge = BrandCaptureBridge(remote_client,A,'rapido',verify_lease=lease)
        channel = tmp_path/'channel.json'
        with CollectorSession(bridge,channel) as session:
            proxy = DeviceCollectorProxy(channel,'rapido')
            def rpc(msg):
                raw=json.dumps(msg).encode()
                assert len(raw)<=MAX
                out=io.BytesIO()
                serve(proxy,io.BytesIO(struct.pack('<I',len(raw))+raw),out)
                reply=out.getvalue()
                assert struct.unpack('<I',reply[:4])[0] <= MAX
                value=json.loads(reply[4:])
                if not value['ok']: raise ValueError(value['error'])
                return value['result']
            assert rpc({'op':'collector_context','task_id':'task-1'})==CONTEXT
            with pytest.raises(ValueError,match='COLLECTOR_TASK_MISMATCH'):
                rpc({'op':'collector_context','task_id':'wrong'})
            with pytest.raises(ValueError,match='UNSUPPORTED_OPERATION'):
                rpc({'op':'result','task_id':'task-1','result':{'outcome':'PASS'}})
            packet={**{k:CONTEXT[k] for k in ('task_id','operation','standard_sha256')},
                    'collection_complete':True,'records':[{'raw':'x'*1300000}], 'outcome':'PASS'}
            raw=json.dumps({'op':'collector_capture','task_id':'task-1','packet':packet}).encode()
            start=rpc({'op':'collector_upload_start','task_id':'task-1','size':len(raw),
                       'sha256':hashlib.sha256(raw).hexdigest()})
            def chunk(offset):
                data=raw[offset:offset+session.CHUNK]
                return rpc({'op':'collector_upload_chunk','task_id':'task-1','upload_id':start['upload_id'],
                            'offset':offset,'data':base64.b64encode(data).decode()})
            with pytest.raises(ValueError,match='COLLECTOR_UPLOAD_ORDER'):chunk(10)
            for offset in range(0,len(raw),session.CHUNK):chunk(offset)
            result=rpc({'op':'collector_upload_commit','task_id':'task-1','upload_id':start['upload_id']})
            download=result['collector_download'];data=bytearray()
            while len(data)<download['size']:
                part=rpc({'op':'collector_download_chunk','task_id':'task-1',
                          'download_id':download['download_id'],'offset':len(data)})
                data.extend(base64.b64decode(part['data']))
            assert hashlib.sha256(data).hexdigest()==download['sha256']
            assert json.loads(data)['result']['outcome']=='FAIL'
            assert len(captures)==1
            current[0]=False
            with pytest.raises(ValueError,match='LEASE_REVOKED'):
                rpc({'op':'collector_context','task_id':'task-1'})
        assert not channel.exists()


def test_brand_trusted_result_readback_rejects_scope_fact_archive(tmp_path):
    result={'complete':True,'outcome':'FAIL'}
    task={**CONTEXT,'state':'COMPLETED','result':result,'capture_sha256':'c'*64,
          'review_result':{'producer':'FUNCTIONS','result_sha256':digest(result),'standard_sha256':'a'*64,
                           'capture_sha256':'c'*64,'outcome':'FAIL','complete':True},
          'file_archive':{'state':'VERIFIED','output':{'state':'VERIFIED','files':[
              {'file_id':'file-1','sha256':'d'*64,'size':100}]}}}
    report={'result_id':'task-1','result_sha256':digest(result)}
    remote=SimpleNamespace(get=lambda *args,**kw:httpx.Response(200,json=task,request=httpx.Request('GET','https://x')))
    worker=BrandCollectorWorker(None,remote,None,'resource-1',1,tmp_path/'journal',scope=('brand-1','p4-rapido-review'))
    assert worker.read_back_result(A,report)=={'file_id':'file-1','sha256':'d'*64,'size':100}
    for key,value in [('execution_id','wrong'),('brand_id','wrong'),('capture_sha256','wrong')]:
        old=task[key];task[key]=value
        with pytest.raises(ExecutionReconciliationRequired):worker.read_back_result(A,report)
        task[key]=old
    task['review_result']['producer']='EMPLOYEE'
    with pytest.raises(ExecutionReconciliationRequired):worker.read_back_result(A,report)
    task['review_result']['producer']='FUNCTIONS'
    task['file_archive']['state']='PENDING'
    with pytest.raises(ExecutionReconciliationRequired):worker.read_back_result(A,report)


def test_assignment_binding_and_native_frames(tmp_path):
    with pytest.raises(ValueError,match='BRAND_ASSIGNMENT_SCOPE_MISMATCH'):
        BrandCaptureBridge(None,{**A,'payload_ref':'wrong'},'rapido',verify_lease=lambda:None)
    with pytest.raises(ValueError,match='FRAME_TOO_LARGE'):
        serve(None,io.BytesIO(struct.pack('<I',MAX+1)),io.BytesIO())
    path=tmp_path/'channel.json';path.write_text(json.dumps({'tool':'columbia','task_id':'task-1'}))
    with pytest.raises(ValueError,match='COLLECTOR_TASK_MISMATCH'):
        DeviceCollectorProxy(path,'rapido').handle({'op':'collector_context','task_id':'task-1'})


def test_device_runner_opens_only_leased_collector_and_reads_functions(tmp_path):
    task = {**CONTEXT, 'result':{'complete':True,'outcome':'FAIL'},
            'file_archive':{'state':'VERIFIED'}}
    def remote(request):
        if request.url.path.endswith('/collector-context'):value=CONTEXT
        elif request.url.path.endswith('/collector-captures'):
            packet=json.loads(request.content)
            value={**task,'capture_sha256':digest(packet),'review_result':{'producer':'FUNCTIONS',
                'standard_sha256':'a'*64,'capture_sha256':digest(packet),'result_sha256':digest(task['result'])}}
        else:
            assert request.url.path.endswith('/collector-result')
            value=task
        return httpx.Response(200,json=value)
    channel=tmp_path/'channel.json'
    calls=[]
    def launch(url):
        assert url=='chrome-extension://'+'a'*32+'/collector.html?p4_task=task-1'
        proxy=DeviceCollectorProxy(channel,'rapido')
        context=proxy.handle({'op':'collector_context','task_id':'task-1'})
        proxy.handle({'op':'collector_capture','task_id':'task-1','packet':{
            'task_id':'task-1','standard_sha256':context['standard_sha256'],'operation':'price',
            'collection_complete':True,'records':[{'raw':'collected'}]}})
        proxy.handle({'op':'collector_finish','task_id':'task-1'})
        calls.append(url)
        return True
    with httpx.Client(transport=httpx.MockTransport(remote),base_url='https://gateway.invalid') as client:
        assert run_brand_assignment(client,A,tool='rapido',verify_lease=lambda:None,channel=channel,
            launch_url='chrome-extension://'+'a'*32+'/collector.html',launch=launch,wait=lambda _:None)=={
                'result_id':'task-1','result_sha256':digest(task['result'])}
        def denied():raise ValueError('LEASE_REVOKED')
        with pytest.raises(ValueError,match='LEASE_REVOKED'):
            run_brand_assignment(client,A,tool='rapido',verify_lease=denied,channel=channel,
                launch_url='chrome-extension://'+'a'*32+'/collector.html',launch=launch)
    assert len(calls)==1 and not channel.exists()


def test_coupon_does_not_finish_at_first_review_revision(tmp_path):
    context={**CONTEXT,'operation':'coupon','coupon_ids':['1','2']}
    reads=[]
    def remote(request):
        if request.url.path.endswith('/collector-context'):value=context
        elif request.url.path.endswith('/collector-captures'):
            packet=json.loads(request.content);result={'complete':False,'outcome':'UNKNOWN'}
            value={**context,'result':result,'capture_sha256':digest(packet),'review_result':{
                'producer':'FUNCTIONS','standard_sha256':'a'*64,'capture_sha256':digest(packet),'result_sha256':digest(result)}}
        else:
            reads.append(True)
            value={**context,'result':{'complete':False,'outcome':'UNKNOWN'},'coupon_review_revision':1,
                   'coupon_checks':{'1':'passed','2':'pending' if len(reads)==1 else 'problem'},
                   'file_archive':{'state':'VERIFIED'}}
        return httpx.Response(200,json=value)
    channel=tmp_path/'channel.json'
    def launch(url):
        proxy=DeviceCollectorProxy(channel,'rapido')
        proxy.handle({'op':'collector_capture','task_id':'task-1','packet':{
            'task_id':'task-1','standard_sha256':'a'*64,'operation':'coupon',
            'collection_complete':True,'records':[{'id':'1'},{'id':'2'}]}})
        proxy.handle({'op':'collector_finish','task_id':'task-1'})
        return True
    with httpx.Client(transport=httpx.MockTransport(remote),base_url='https://gateway.invalid') as client:
        run_brand_assignment(client,A,tool='rapido',verify_lease=lambda:None,channel=channel,
            launch_url='chrome-extension://'+'a'*32+'/collector.html',launch=launch,wait=lambda _:None)
    assert len(reads)==2


def test_portable_brand_scope_uses_task_grant_and_no_local_business_token(tmp_path, monkeypatch):
    from p4 import portable_review as portable
    scope={'brand_id':'842552234f8c9496f6c55ba2359ae221','application_id':'p4-rapido-review','task_id':'task-1'}
    link='ops-p4-review://start?brand_id='+scope['brand_id']+'&application_id=p4-rapido-review&task_id=task-1'
    assert portable.parse_start_url(link)==scope
    from datetime import datetime,timezone,timedelta
    grant={**scope,'device_bearer':'x'*40,'resource_id':'task-resource','resource_generation':1,
           'expires_at':(datetime.now(timezone.utc)+timedelta(minutes=30)).isoformat()}
    monkeypatch.setattr(portable,'await_approval',lambda *args,**kwargs:grant)
    calls=[]
    portable.start_portable_review(scope,'https://gateway.invalid',tmp_path,None,'',None,
        browser_open=lambda _:True,run=lambda *args,**kwargs:calls.append(kwargs),
        collector_channel=tmp_path/'rapido-collector.json',
        collector_launch_url='chrome-extension://'+'a'*32+'/collector.html')
    assert calls[0]['task_id']=='task-1'
    assert calls[0]['config']['P4_DEVICE_BEARER']=='x'*40
    assert calls[0]['config']['P4_LOCAL_TOOL_BEARER']==''


def test_unknown_brand_start_is_not_relaunched_on_poll_or_process_restart(tmp_path):
    assignment={**A,'source_application':'ops-p4-review','message_type':'EXECUTION_ASSIGNMENT'}
    invoked=[]
    def core(request):
        body=json.loads(request.content or '{}');path=request.url.path
        if path.endswith('/resources/resource-1'):value={'revision':1}
        elif path.endswith('/heartbeats'):value={'revision':2}
        elif path.endswith('/claims'):value={'assignment':assignment}
        elif path.endswith('/lease-checks'):value={**body,'execution_id':'exec-1','execution_revision':3}
        elif path.endswith('/lease-renewals'):value={'revision':4}
        elif path.endswith('/events'):value={'execution_revision':5}
        else:pytest.fail(path)
        return httpx.Response(200,json=value)
    def unknown(*args,**kwargs):
        invoked.append(True)
        raise ExecutionReconciliationRequired('BRAND_CAPTURE_OUTCOME_UNKNOWN')
    with httpx.Client(transport=httpx.MockTransport(core),base_url='https://core.invalid') as client:
        def process():return BrandCollectorWorker(client,None,None,'resource-1',1,tmp_path/'journal',
            scope=('brand-1','p4-rapido-review'),runner=unknown,online=lambda _:True)
        worker=process()
        with pytest.raises(ExecutionReconciliationRequired,match='OUTCOME_UNKNOWN'):worker.step()
        with pytest.raises(ExecutionReconciliationRequired,match='RECONCILIATION_REQUIRED'):worker.step()
        with pytest.raises(ExecutionReconciliationRequired,match='RECONCILIATION_REQUIRED'):process().step()
    assert len(invoked)==1


def test_parallel_grants_cannot_replace_an_existing_native_channel(tmp_path):
    bridge=SimpleNamespace(tid='task-1',tool='rapido')
    channel=tmp_path/'channel.json'
    with CollectorSession(bridge,channel):
        original=channel.read_bytes()
        with pytest.raises(ValueError,match='COLLECTOR_CHANNEL_RECONCILIATION_REQUIRED'):
            with CollectorSession(bridge,channel):pytest.fail('replaced an active task')
        assert channel.read_bytes()==original
    assert not channel.exists()

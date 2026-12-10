from dataclasses import asdict
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import threading
import time
from types import SimpleNamespace
from zipfile import ZipFile

from contextlib import ExitStack
import httpx
import pytest

from p4.bape_client_runtime import BapeClientRuntime, serve_bape_client
from p4.tools.bape.client_collector.catalog_exports import CatalogExportIntent, CatalogExportFile
from p4.tools.bape.client_collector.catalog_export_browser import CATALOG_EXPORT_CHECKS

TID='a'*32
SCOPE={'task_id':TID,'execution_id':'execution-1','brand_id':'brand-1',
       'application_id':'p4-bape-price-verification','store_id':'22','resource_id':'resource-1',
       'resource_generation':1,'lease_id':'lease-1','fencing_token':2,'input_sha256':'f'*64}
SIGNER=('brand-1','existing-test-key',b's'*32)
TOKEN='t'*40
PREFIX='/api/v1/brands/BAPE/prices'

@pytest.fixture
def local_client():
    with ExitStack() as stack:
        def connect(runtime):
            origin=stack.enter_context(serve_bape_client(runtime,TOKEN))
            return stack.enter_context(httpx.Client(base_url=origin,trust_env=False))
        yield connect




def contract(root):
    value={'version':'synthetic-v1','brand_code':'BAPE','store_name':'合成店铺','store_id':'22',
           'operator_id':'1','operator_name':'synthetic','operator_display_name':'synthetic',
           'event_type':'1','evidence_file':'catalog-evidence.json','all_goods_query':{'type':2,'storeId':'22'},
           'record_status_values':{'pending':['0','1','2'],'complete':['3'],'failed':[]},
           'container_format':'ZIP','exclusive_operator':True,'binding_window_seconds':120,
           'record_status_rule':'GOODS_COUNTS_V1'}
    proof={**value,'kind':'CATALOG_EXPORT_CONTRACT_EVIDENCE','checks':{key:True for key in
        (*CATALOG_EXPORT_CHECKS,'zip_container_members','exclusive_operator_confirmed','record_scope_normalization')}}
    raw=json.dumps(proof).encode();(root/value['evidence_file']).write_bytes(raw)
    value['evidence_sha256']=hashlib.sha256(raw).hexdigest()
    (root/'catalog-export-contract.json').write_text(json.dumps(value),encoding='utf-8')


class Backend:
    brand_code='BAPE';store_name='合成店铺'
    def __init__(self, root):
        self.runtime=root;self.context=self.page=self._pw=self._lock=None
        self.calls=[];self.threads=[]
    def record(self, event):self.calls.append(event);self.threads.append(threading.get_ident())
    def connect(self):
        self.record('connect');self.context=self.page=self._pw=self._lock=object()
    def close(self):
        self.record('close');self.context=self.page=self._pw=self._lock=None
    def prepare_catalog_export(self, ident, directory):
        self.record('prepare')
        return CatalogExportIntent(ident,'BAPE',self.store_name,'22','1','2026-12-09T00:00:00Z',1,1,1,(),'synthetic-v1','ZIP',True)
    def submit_catalog_export(self,intent):self.record('submit');return SimpleNamespace(acknowledged=True,platform_ids=('123',))
    def poll_catalog_export(self,intent,ids):
        self.record('poll');return SimpleNamespace(state='COMPLETE',parts=[SimpleNamespace(task_id='123',status='COMPLETE',file_name='catalog.zip')])
    def download_catalog_export(self,intent,part,directory):
        self.record('download');directory.mkdir(parents=True)
        path=directory/'123.zip'
        with ZipFile(path,'w') as archive:archive.writestr('catalog.xlsx',b'raw workbook bytes - never parsed on employee')
        data=path.read_bytes()
        return CatalogExportFile('123','catalog.zip',path,hashlib.sha256(data).hexdigest(),len(data),
                                 '2026-12-09T00:00:01Z','2026-12-09T00:00:02Z')


def runtime(tmp_path, backend=None):
    return BapeClientRuntime(tmp_path,SCOPE,'合成店铺',SIGNER,verify_private_root=lambda:None,
                             backend=backend or Backend(tmp_path))


def test_original_browser_source_and_dependency_extraction():
    root=Path(__file__).parents[1]/'tools/bape/client_collector'
    manifest=json.loads((root/'source-sha256.json').read_text())
    assert hashlib.sha256((root/'catalog_export_browser.py').read_bytes()).hexdigest()==manifest['source_files']['catalog_export_browser.py']
    script='''
import sys
class Reject:
 def find_spec(self,fullname,*args):
  if fullname.startswith(('openpyxl','pandas','bape_launch','p4.tools.bape.original')):
   raise RuntimeError('business dependency imported: '+fullname)
sys.meta_path.insert(0,Reject())
import p4.bape_client_runtime
import p4.tools.bape.client_collector.catalog_export_browser
import p4.tools.bape.client_collector.price_browser
assert 'playwright' not in sys.modules
assert 'fastapi' not in sys.modules
print('MINIMAL_IMPORT_PASS')
'''
    result=subprocess.run([sys.executable,'-c',script],capture_output=True,text=True)
    assert result.returncode==0,result.stderr
    assert 'MINIMAL_IMPORT_PASS' in result.stdout


def test_scoped_raw_capture_and_existing_stop_signature(tmp_path,local_client):
    contract(tmp_path);client_runtime=runtime(tmp_path);backend=client_runtime.backend
    try:
        client=local_client(client_runtime);headers={'Authorization':'Bearer '+TOKEN}
        assert client.get(PREFIX+'/status',headers=headers).json()['capabilities']['catalog_export_collection']
        assert client.get(PREFIX+'/captures/'+TID,headers=headers).status_code==404
        assert not backend.calls
        bad={**SCOPE,'execution_id':'wrong'}
        body={'task_id':TID,'p4_execution':bad}
        assert client.post(PREFIX+'/captures',json=body,headers={**headers,'Idempotency-Key':TID}).status_code==409
        body['p4_execution']=SCOPE
        assert client.post(PREFIX+'/captures',json=body,headers={**headers,'Idempotency-Key':TID}).json()['phase']=='WAITING_EXPORT'
        reply=client.get(PREFIX+'/captures/'+TID,headers=headers)
        assert reply.status_code==200,reply.text
        assert reply.json()['phase']=='COMPLETE'
        data=client.get(PREFIX+'/captures/'+TID+'/content',headers=headers).content
        with ZipFile(io.BytesIO(data)) as archive:assert archive.read('catalog.xlsx').startswith(b'raw workbook')
        assert backend.calls.count('submit')==1
        assert client.post(PREFIX+'/captures',json=body,headers={**headers,'Idempotency-Key':TID}).json()['phase']=='COMPLETE'
        assert backend.calls.count('submit')==1
        wrong=client.get(PREFIX+'/captures/'+'b'*32+'/content',headers=headers)
        assert wrong.status_code==404
        for _ in range(100):
            stop=client.post(PREFIX+'/p4-stop-receipts',json={**SCOPE,'local_run_id':TID},headers=headers)
            if stop.status_code==200:break
            assert stop.status_code==409,stop.text
            time.sleep(.01)
        else:pytest.fail('no stop receipt')
        import hmac
        from p4.platform import canonical
        receipt=stop.json()
        assert receipt['signature']==hmac.digest(SIGNER[2],canonical(receipt['payload']),'sha256').hex()
        assert receipt['payload']['control_channel']=='CLOSED'
        assert backend.context is None
        assert len(set(backend.threads))==1
    finally:client_runtime.close()


def test_missing_contract_and_task_authority_do_not_open_browser(tmp_path,local_client):
    with pytest.raises(ValueError,match='AUTHORITY_REQUIRED'):
        BapeClientRuntime(tmp_path,SCOPE,'合成店铺',None,verify_private_root=lambda:None)
    client_runtime=runtime(tmp_path)
    try:
        client=local_client(client_runtime);headers={'Authorization':'Bearer '+TOKEN}
        assert client.get(PREFIX+'/status',headers=headers).json()['capabilities']['catalog_export_collection'] is False
        assert client.post(PREFIX+'/captures',json={'task_id':TID,'p4_execution':SCOPE},headers={**headers,'Idempotency-Key':TID}).status_code==503
        assert not client_runtime.backend.calls
        assert client.get(PREFIX+'/status').status_code==403
        assert client.get(PREFIX+'/status',headers={**headers,'Origin':'https://attacker.invalid'}).status_code==403
        for path in ('/files','/verifications'):
            assert client.post(PREFIX+path,headers=headers,json={}).status_code==404
    finally:client_runtime.close()


def test_raw_collector_retains_existing_unknown_and_no_resubmit_rule(tmp_path):
    import ast,inspect,textwrap
    from p4.bape_collector import BapeCollector
    from p4.bape_client_runtime import RawCollector
    def normalized(method):
        node=ast.parse(textwrap.dedent(inspect.getsource(method)))
        for item in ast.walk(node):
            if isinstance(item,ast.ImportFrom) and item.names[0].name=='CatalogExportIntent':
                item.module='COLLECTOR_CONTRACTS';item.level=0
        return ast.dump(node,include_attributes=False)
    assert normalized(BapeCollector.step)==normalized(RawCollector.step)
    backend=Backend(tmp_path)
    def unknown(intent):backend.record('submit');raise TimeoutError('synthetic unknown')
    backend.submit_catalog_export=unknown
    collector=RawCollector(backend,tmp_path/'captures','22')
    assert collector.step(TID)['phase']=='UNKNOWN'
    assert collector.step(TID)['phase']=='COMPLETE'
    assert backend.calls.count('submit')==1


def test_embedded_loopback_server_uses_same_runtime_and_closes(tmp_path):
    import httpx
    from p4.bape_client_runtime import serve_bape_client
    contract(tmp_path);client_runtime=runtime(tmp_path)
    with serve_bape_client(client_runtime,TOKEN) as origin:
        assert origin.startswith('http://127.0.0.1:')
        with httpx.Client(base_url=origin,trust_env=False) as client:
            assert client.get(PREFIX+'/status').status_code==403
            assert client.get(PREFIX+'/status',headers={'Authorization':'Bearer '+TOKEN}).status_code==200
    assert client_runtime.closed
    client_runtime.close()


def test_existing_worker_keeps_internal_runtime_through_readback_and_stop_proof(tmp_path, monkeypatch):
    import httpx
    from datetime import datetime,timezone,timedelta
    from p4 import pilot_worker
    from p4 import bape_client_runtime as module
    from p4 import bape_stop_protocol
    contract(tmp_path)
    assignment={**SCOPE,'payload_ref':TID,'execution_target':'EMPLOYEE_AGENT','protocol_version':'1.1-draft.1',
                'source_application':'ops-p4-review','message_type':'EXECUTION_ASSIGNMENT'}
    task={**SCOPE,'shop_id':'22','tool':'bape','parameters':{},'standard_sha256':SCOPE['input_sha256'],
          'stop_proof_required':True,'state':'PREPARED'}
    # The transport fixture represents already independently calculated Functions output.
    receipt={'task_id':TID,'execution_id':SCOPE['execution_id'],'result_id':TID,'result_sha256':'e'*64}
    output={'state':'VERIFIED','files':[{'file_id':'file-result','sha256':'d'*64,'size':50}]}
    calls=[];instances=[]
    original_runtime=module.BapeClientRuntime
    def make_runtime(root,scope,name,signer,**options):
        value=original_runtime(root,scope,name,signer,backend=Backend(root),**options)
        instances.append(value)
        return value
    monkeypatch.setattr(module,'BapeClientRuntime',make_runtime)
    monkeypatch.setattr(bape_stop_protocol,'configured_signer',lambda *args:SIGNER)
    monkeypatch.setitem(sys.modules,'private_data',SimpleNamespace(ensure_private_data_dir=lambda *args,**kwargs:tmp_path))
    def gateway(request):
        path=request.url.path;body=json.loads(request.content or '{}') if 'multipart' not in request.headers.get('content-type','') else {}
        calls.append(path)
        if path.endswith('/resources/'+SCOPE['resource_id']):value={'revision':1}
        elif path.endswith('/heartbeats'):value={'revision':2}
        elif path.endswith('/claims'):value={'assignment':assignment}
        elif path.endswith('/lease-checks'):value={**body,'execution_id':SCOPE['execution_id'],'execution_revision':3}
        elif path.endswith('/lease-renewals'):value={'revision':4}
        elif path.endswith('/events'):
            value={'event_id':body['event_id'],'dispatch_state':body['status'],'execution_revision':10+body['event_revision'],
                   'business_validation_required':False,'lease_current':True}
            if body['status']=='EXECUTION_COMPLETED':value['closure_state']='RECEIVED'
        elif path.endswith('/input'):
            if task.get('result_receipt'):
                assert instances and not instances[0].closed
            value=task
        elif path.endswith('/bape-capture'):
            assert not instances[0].closed
            task.update(result_receipt=receipt,result={'output_sha256':'d'*64,'output_size':50},state='COMPLETED',
                        file_archive={'state':'VERIFIED','output':output})
            value={**receipt,'output_sha256':'d'*64,'file_archive':task['file_archive']}
        elif path.endswith('/stop-proof'):
            assert not instances[0].closed
            assert body['payload']['control_channel']=='CLOSED'
            assert instances[0].backend.context is None
            from p4.platform import digest
            value={'task_id':TID,'execution_id':SCOPE['execution_id'],'proof_sha256':digest(body),'state':'RECORDED'}
        elif path.endswith('/progress'):value=body
        else:pytest.fail(path)
        return httpx.Response(200,json=value)
    actual_client=httpx.Client
    def client(*args,**kwargs):
        if str(kwargs.get('base_url','')).startswith('https://gateway.invalid'):
            kwargs['transport']=httpx.MockTransport(gateway)
        return actual_client(*args,**kwargs)
    monkeypatch.setattr(pilot_worker.httpx,'Client',client)
    config={'P4_DEVICE_ORIGIN':'https://gateway.invalid','P4_DEVICE_BRAND_ID':SCOPE['brand_id'],
            'P4_DEVICE_APPLICATION_ID':SCOPE['application_id'],'P4_RESOURCE_ID':SCOPE['resource_id'],
            'P4_RESOURCE_GENERATION':1,'P4_DEVICE_BEARER':'synthetic-device-bearer','P4_LOCAL_TOOL_BEARER':TOKEN,
            'P4_BAPE_COLLECTOR_ROOT':str(tmp_path),'P4_BAPE_STOP_SIGNER_JSON':'synthetic-reference'}
    pilot_worker.serve_pilot_device(tmp_path/'journal',None,threading.Event(),config=config,task_id=TID,
                                   expires_at=datetime.now(timezone.utc)+timedelta(seconds=30))
    assert len(instances)==1 and instances[0].closed
    assert any(path.endswith('/stop-proof') for path in calls)
    assert instances[0].backend.calls.count('submit')==1


def test_portable_bape_entry_uses_internal_runtime_config_without_external_origin(tmp_path, monkeypatch):
    from datetime import datetime,timezone,timedelta
    from p4 import portable_review
    scope={key:SCOPE[key] for key in ('brand_id','application_id','task_id')}
    monkeypatch.setenv('P4_BAPE_COLLECTOR_ROOT',str(tmp_path))
    monkeypatch.setenv('P4_BAPE_STOP_SIGNER_JSON','existing-config-reference')
    monkeypatch.setattr(portable_review,'await_approval',lambda *args,**kwargs:{**scope,
        'device_bearer':'x'*40,'resource_id':'resource-1','resource_generation':1,
        'expires_at':(datetime.now(timezone.utc)+timedelta(minutes=20)).isoformat()})
    calls=[]
    portable_review.start_portable_review(scope,'https://gateway.invalid',tmp_path,None,TOKEN,threading.Event(),
        browser_open=lambda _:True,run=lambda *args,**kwargs:calls.append((args,kwargs)))
    assert len(calls)==1
    args,options=calls[0]
    assert args[1]=='http://127.0.0.1'
    assert options['config']['P4_BAPE_COLLECTOR_ROOT']==str(tmp_path)
    assert options['config']['P4_BAPE_STOP_SIGNER_JSON']=='existing-config-reference'
    assert options['task_id']==TID

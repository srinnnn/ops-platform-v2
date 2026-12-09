"""节点②隔离真实 HTTP 夹具。仅合成材料，不访问商家，不认证部署或停机。"""
from base64 import b64encode, urlsafe_b64encode
from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import secrets
import socket
import threading
import time
from urllib.parse import urlsplit
from uuid import uuid4
from zipfile import ZipFile

import httpx
from openpyxl import Workbook

from platform_task_workspace import TaskWorkspaceClient
from p4.core_service_files import CoreServiceFileTransport
from p4.pilot import create_pilot_app
from p4.pilot_authority import PilotAuthority
from p4.platform import digest
from p4.web_authority import SESSION, CSRF

CORE_AUTHORITY = 'https://core.synthetic.invalid'
PUBLIC_ORIGIN = 'https://functions.synthetic.invalid'
PREFIX = '/api/p4/v1'


def json_result(response, expected=(200,)):
    if response.status_code not in expected:
        # Credential endpoints may return synthetic secrets. Never echo bodies.
        try:
            value=response.json();code=value.get('detail') or value.get('error',{}).get('code')
        except ValueError:code=None
        code=code if isinstance(code,str) and code.replace('_','').isalnum() else 'UNCLASSIFIED'
        raise AssertionError(f'{response.request.method} {response.request.url.path}: HTTP {response.status_code} {code}, expected {expected}')
    return response.json()


class LoopbackCoreTransport(httpx.BaseTransport):
    """Redirect authority URLs to an actual local server; never substitutes a response."""
    def __init__(self, core_url):
        parsed = urlsplit(core_url)
        if parsed.scheme != 'http' or parsed.hostname != '127.0.0.1' or not parsed.port or parsed.path not in ('', '/'):
            raise ValueError('SYNTHETIC_LOOPBACK_CORE_REQUIRED')
        self.port = parsed.port
        self.inner = httpx.HTTPTransport(trust_env=False)
        self.request_count = 0
        self.failures = []

    def handle_request(self, request):
        if request.url.host != 'core.synthetic.invalid' or not request.url.path.startswith('/api/core/v1/'):
            raise ValueError('UNEXPECTED_INTEGRATION_TARGET')
        self.request_count += 1
        url = request.url.copy_with(scheme='http', host='127.0.0.1', port=self.port)
        headers = dict(request.headers)
        headers['host'] = f'127.0.0.1:{self.port}'
        response=self.inner.handle_request(httpx.Request(request.method, url, headers=headers,
            stream=request.stream, extensions=request.extensions))
        if response.status_code>=400:
            try:
                value=json.loads(response.read());code=value.get('error',{}).get('code')
            except (ValueError,AttributeError):code='UNCLASSIFIED'
            self.failures.append((request.method,request.url.path,response.status_code,code))
        return response

    def close(self):
        # Consumers own short-lived clients; this shared actual network pool has one owner.
        pass

    def shutdown(self):
        self.inner.close()


def workbook(sheets):
    book = Workbook(); book.remove(book.active)
    for name, rows in sheets.items():
        sheet = book.create_sheet(name)
        for row in rows: sheet.append(row)
    output = BytesIO(); book.save(output); book.close()
    return output.getvalue()


def encoded(name, data):
    return {'name': name + '.xlsx', 'base64': b64encode(data).decode()}


def materials(tool):
    if tool == 'rapido':
        price = workbook({'price': [['SPU', '吊牌价', '页面价'], ['SYNTHETIC001', 100, 80]]})
        backend = workbook({'backend': [['款号', 'SKU', '吊牌价', '售价'], ['SYNTHETIC001', '001', 100, 81]]})
        return {'operation':'price','files':{'price':encoded('synthetic-price',price)}}, {'files':{'backend':encoded('synthetic-backend',backend)}}, 'FAIL'
    if tool == 'columbia':
        standard = workbook({name:[['title'],['日期','发布时间','分类','投放社群','参考文案'],
            ['11/19','09:00','type',name,'SYNTHETIC']] for name in ('排期-正价','排期-奥莱')})
        return {'mode':'web','confirmed':True,'year':2026,'files':{'brand':encoded('synthetic-schedule',standard)}}, {
            'records':[{'id':'synthetic-123','name':'1119正价','start':'2026-11-19','end':'2026-11-19','speech':'SYNTHETIC','status':'生效中'}]}, 'PASS'
    code = 'SYNTHETIC0001'
    original = workbook({'Prices':[['PLU','目标价'],[code,'12.30']]})
    header = [None]*24; row = [None]*24
    for index,value in {0:'商品编码',1:'商品ID',13:'价格类型',23:'状态'}.items():header[index]=value
    for index,value in {0:code,1:'1',13:'标准价格',23:'销售中'}.items():row[index]=value
    catalog = workbook({'SPU信息':[[],header,row], 'SKU信息':[[],['商品编码','SKU编码','SKU ID',None,'销售价','吊牌价','是否禁用'],[code,code+'01','2',None,'12.30','100','否']]})
    output=BytesIO()
    with ZipFile(output,'w') as archive:archive.writestr('synthetic-catalog.xlsx',catalog)
    return {'original':original,'mapping':{'sheet':'Prices','header_row':1,'code_column':1,'price_column':2,'grain':'PLU'}}, {'content':output.getvalue()}, 'PASS'


@contextmanager
def functions_server(manifest):
    import uvicorn
    transport = LoopbackCoreTransport(manifest['core_url'])
    service = CoreServiceFileTransport(CORE_AUTHORITY, lambda:manifest['workload_bearer'], http_transport=transport)
    workspace_http = httpx.Client(base_url=CORE_AUTHORITY+'/api/core/v1/',transport=transport,trust_env=False)
    pilots = [{key:value for key,value in row.items() if key!='workspace_bearer'} for row in manifest['pilots']]
    clients = {(row['brand_id'],row['application_id']):TaskWorkspaceClient(workspace_http,'P4',row['application_id'],row['brand_id'],
                lambda row=row:row['workspace_bearer']) for row in manifest['pilots']}
    authority = PilotAuthority(PUBLIC_ORIGIN, CORE_AUTHORITY, service, transport=transport)
    app = create_pilot_app(None,authority,pilots,service=service,workspace_clients=clients)
    sock=socket.socket();sock.bind(('127.0.0.1',0))
    server=uvicorn.Server(uvicorn.Config(app,access_log=False,log_level='error'))
    thread=threading.Thread(target=server.run,kwargs={'sockets':[sock]},daemon=True)
    try:
        thread.start();deadline=time.monotonic()+10
        while not server.started:
            if not thread.is_alive() or time.monotonic()>deadline:raise RuntimeError('FUNCTIONS_HTTP_START_FAILED')
            thread.join(.01)
        yield 'http://127.0.0.1:'+str(sock.getsockname()[1]),transport
    finally:
        server.should_exit=True;thread.join(timeout=15);sock.close()
        service.close();workspace_http.close();transport.shutdown()


def session_client(url, session):
    return httpx.Client(base_url=url,cookies={SESSION:session['session'],CSRF:session['csrf']},
        headers={'Origin':PUBLIC_ORIGIN,'X-CSRF-Token':session['csrf']},trust_env=False,timeout=60)


def claim_task(core, manifest, pilot, task):
    verifier=urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip('=')
    challenge=urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip('=')
    body={'brand_id':pilot['brand_id'],'application_id':pilot['application_id'],'task_id':task['task_id'],'code_challenge':challenge}
    json_result(core.post('/api/core/v1/automation/my-review-session-grants',json=body))
    # Redeem uses no employee session; the verifier is this isolated task's synthetic proof.
    with httpx.Client(base_url=manifest['core_url'],trust_env=False) as public:
        grant=json_result(public.post('/api/core/v1/automation/review-session-grants/redeem',json={'code_verifier':verifier}))
    device=httpx.Client(base_url=manifest['core_url']+'/api/core/v1/automation/',trust_env=False,
        headers={'Authorization':'Bearer '+grant['device_bearer']},timeout=20)
    rid=grant['resource_id'];generation=grant['resource_generation']
    row=json_result(device.get('resources/'+rid))
    heartbeat=json_result(device.post('resources/'+rid+'/heartbeats',json={'resource_generation':generation,
        'expected_revision':row['revision'],'event_id':uuid4().hex,'runtime_version':row['runtime_version'],
        'observed_at':datetime.now(timezone.utc).isoformat()}))
    claim=json_result(device.post('resources/'+rid+'/claims',json={'resource_generation':generation,
        'expected_revision':heartbeat['revision'],'idempotency_key':uuid4().hex}))
    assignment=claim['assignment']
    assert assignment['task_id']==task['task_id'] and assignment['execution_id']==task['execution_id']
    report={**assignment,'message_type':'EXECUTION_REPORT','status':'RUNNING','event_revision':1,
            'event_id':task['task_id']+'-1','progress':1,'result_ref':None,'error_code':None}
    json_result(device.post('executions/'+assignment['execution_id']+'/events',json=report))
    headers={'Authorization':'Bearer '+grant['device_bearer'],'X-P4-Resource-Id':rid,
             'X-P4-Resource-Generation':str(generation),'X-P4-Execution-Id':assignment['execution_id'],
             'X-P4-Lease-Id':assignment['lease_id'],'X-P4-Fencing-Token':str(assignment['fencing_token'])}
    return device,assignment,headers


def run_batch(manifest, origin):
    """Three representative records exercise transport, not nodes ③–⑧ business acceptance."""
    report={'scope':'SYNTHETIC_NODE_2_HTTP_ONLY','execution_driver':'MANUAL_HTTP_API',
            'worker_native_client_executed':False,'merchant_access':'NOT_RUN',
            'tasks':[],'denied':{},'closure':'NOT_VERIFIED'}
    with session_client(origin,manifest['sessions']['user']) as employee, session_client(
            manifest['core_url'],manifest['sessions']['user']) as core, session_client(
            origin,manifest['sessions']['outsider']) as outsider, session_client(
            manifest['core_url'],manifest['sessions']['admin']) as admin:
        for pilot in manifest['pilots']:
            tool=pilot['tool'];standard,raw,expected=materials(tool);key='node2-'+tool
            common={'Idempotency-Key':key}
            if tool=='bape':
                path=PREFIX+'/bape/price-verifications'
                data={key:pilot[key] for key in ('brand_id','application_id','shop_id')}
                data['mapping']=json.dumps(standard['mapping'])
                response=employee.post(path,data=data,files={'file':('synthetic-standard.xlsx',standard['original'])},headers=common)
                task=json_result(response,(202,));create_again=lambda:employee.post(path,data=data,files={'file':('synthetic-standard.xlsx',standard['original'])},headers=common)
            else:
                path=PREFIX+'/'+tool+'/tasks'
                if tool=='rapido':
                    body={key:pilot[key] for key in ('brand_id','application_id','shop_id')};body['standard']=standard
                    params={}
                else:
                    body=standard;params={key:pilot[key] for key in ('brand_id','shop_id')}
                bad=employee.post(path,json=body,params=params,headers={**common,'X-CSRF-Token':'wrong'})
                assert bad.status_code==403;report['denied'][tool+'_csrf']=bad.status_code
                task=json_result(employee.post(path,json=body,params=params,headers=common),(201,))
                create_again=lambda:employee.post(path,json=body,params=params,headers=common)
            assert json_result(create_again(),(201,202))['task_id']==task['task_id']
            tid=task['task_id'];taskpath=PREFIX+'/tasks/'+tid
            denied=outsider.get(taskpath);assert denied.status_code in (403,404)
            report['denied'][tool+'_outsider']=denied.status_code
            changed=employee.put(taskpath+'/original',content=b'synthetic-tamper',headers={'X-P4-Filename':'synthetic.xlsx'})
            assert changed.status_code==422;report['denied'][tool+'_input_tamper']=changed.status_code
            if tool!='bape':
                task=json_result(employee.post(PREFIX+'/'+tool+'/tasks/'+tid+'/dispatch'))
            device,assignment,headers=claim_task(core,manifest,pilot,task)
            try:
                collector=taskpath+'/input' if tool=='bape' else PREFIX+'/'+tool+'/tasks/'+tid+'/collector-context'
                invalid=employee.get(collector,headers={**headers,'X-P4-Lease-Id':'wrong-lease'})
                assert invalid.status_code in (403,404,409);report['denied'][tool+'_lease']=invalid.status_code
                mismatch=employee.get(collector,headers={**headers,'X-P4-Fencing-Token':str(assignment['fencing_token']+1)})
                assert mismatch.status_code in (403,404,409);report['denied'][tool+'_fence']=mismatch.status_code
                context=json_result(employee.get(collector,headers=headers))
                if tool=='bape':
                    content=raw['content'];timestamp='2026-12-09T00:00:00Z'
                    metadata={'collection_complete':True,'intent':{'run_id':tid,'brand_code':'BAPE','store_name':'SYNTHETIC BAPE',
                        'store_id':pilot['shop_id'],'operator_id':'synthetic-operator','submitted_after':timestamp,
                        'expected_products':1,'expected_skus':1,'expected_parts':1,'baseline_ids':[],
                        'contract_version':'synthetic-node2','container_format':'ZIP','exclusive_operator':True},
                        'file':{'task_id':'synthetic-export','file_name':'synthetic-catalog.zip','sha256':sha256(content).hexdigest(),
                                'size':len(content),'created_at':timestamp,'downloaded_at':timestamp,'workbook_count':1}}
                    json_result(employee.put(taskpath+'/bape-capture',headers=headers,data={'metadata':json.dumps(metadata)},
                                              files={'file':('synthetic-capture.zip',content,'application/zip')}))
                    final=json_result(employee.get(taskpath))
                else:
                    packet={'task_id':tid,'operation':context['operation'],'standard_sha256':context['standard_sha256'],
                            'collection_complete':True,**raw,'outcome':'PASS','result':{'outcome':'PASS'}}
                    final=json_result(employee.post(PREFIX+'/'+tool+'/tasks/'+tid+'/collector-captures',headers=headers,json=packet))
                fact=final['review_result'];assert final['review_outcome']==expected and fact['producer']=='FUNCTIONS'
                assert fact['result_sha256']==digest(final['result'])
                assert final['file_archive']['state']=='VERIFIED'
                for phase in ('inputs','output'):
                    item=final['file_archive'][phase]['files'][0]
                    access=json_result(employee.post(taskpath+'/files/'+item['file_id']+'/access-authorizations'))
                    downloaded=employee.get(taskpath+'/files/'+item['file_id'],params={'authorization_id':access['authorization_id']})
                    assert downloaded.status_code==200 and len(downloaded.content)==item['size']
                    assert sha256(downloaded.content).hexdigest()==item['sha256']
                # A second unexecuted task proves real pagination and that totals
                # include UNKNOWN work without inventing another business result.
                if tool=='bape':
                    pending_body={key:pilot[key] for key in ('brand_id','application_id','shop_id')}
                    pending_body.update(tool='bape',operation='price_review',parameters={'mapping':standard['mapping']},
                                        standard_sha256=sha256(standard['original']).hexdigest())
                    pending=json_result(employee.post(PREFIX+'/tasks',json=pending_body,
                                        headers={'Idempotency-Key':key+'-pending'}),(201,))
                else:
                    pending=json_result(employee.post(path,json=body,params=params,
                                        headers={'Idempotency-Key':key+'-pending'}),(201,))
                pending_id=pending['task_id'];assert pending_id!=tid
                query={key:pilot[key] for key in ('brand_id','application_id')}
                base='/api/core/v1/admin/review-collections'
                listed=json_result(admin.get(base,params={**query,'limit':1}))
                assert len(listed['items'])==1 and listed['next_cursor']
                second=json_result(admin.get(base,params={**query,'limit':1,'cursor':listed['next_cursor']}))
                assert len(second['items'])==1 and second['next_cursor'] is None
                items=listed['items']+second['items']
                assert {item['task_id'] for item in items}=={tid,pending_id}
                assert next(item for item in items if item['task_id']==pending_id)['outcome']=='UNKNOWN'
                detail=json_result(admin.get(base+'/'+tid,params=query))
                summary=json_result(admin.get(base+'/summary',params=query))
                assert detail['source_state']=='AVAILABLE' and detail['binding_state']=='BOUND'
                assert detail['outcome']==expected and detail['review_result']==fact
                assert detail['timing']==final['timing'] and summary['total']==2 and summary['result_count']==1
                assert summary['outcomes'][expected]==1
                assert summary['outcomes']['UNKNOWN']==1
                assert isinstance(final['timing']['executionMs'],int) and isinstance(final['timing']['deliveryMs'],int)
                report['tasks'].append({'tool':tool,'task_id':tid,'brand_id':pilot['brand_id'],'application_id':pilot['application_id'],
                    'outcome':expected,'producer':fact['producer'],'result_sha256':fact['result_sha256'],
                    'files_verified':sum(len(final['file_archive'][phase]['files']) for phase in ('inputs','output')),
                    'timing':final['timing'],'monitor_total':summary['total'],'pending_task_id':pending_id,
                    'monitor_pages':2,'execution_id':assignment['execution_id']})
                if tool=='columbia' and manifest.get('expire_url'):
                    with httpx.Client(trust_env=False) as control:
                        json_result(control.post(manifest['expire_url'],json={'execution_id':assignment['execution_id']},
                            headers={'Authorization':'Bearer '+manifest['stop_token']}))
                    expired=employee.get(collector,headers=headers)
                    assert expired.status_code in (403,404,409)
                    report['denied']['expired_lease']=expired.status_code
            finally:device.close()
    assert len(report['tasks'])==3
    return report

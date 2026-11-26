"""Opt-in Windows/Edge real-extension tests; never use an existing browser profile."""
import base64,hashlib,json,os,shutil,subprocess,sys,threading,winreg
from queue import Queue,Empty
from contextlib import contextmanager,ExitStack
from pathlib import Path
from urllib.parse import unquote
import pytest
import httpx
from openpyxl import Workbook
from fastapi.testclient import TestClient
from p4.platform import CoreClient,create_app
from p4.agent import Agent
from p4.core_files import CoreFiles
from p4.file_archive import TaskFileArchive
from p4.runtime import LocalRuntime
from p4.tests.conftest import core
from p4.tests.test_core_integration import now
ROOT=Path(__file__).resolve().parents[2]

@contextmanager
def register(name,path):
    key='Software\\Microsoft\\Edge\\NativeMessagingHosts\\'+name
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,key):raise RuntimeError('EXISTING_REGISTRATION: '+name)
    except FileNotFoundError:pass
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER,key) as reg:winreg.SetValueEx(reg,'',0,winreg.REG_SZ,str(path))
    try:yield
    finally:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,key) as reg:current=winreg.QueryValueEx(reg,'')[0]
        if current!=str(path):raise RuntimeError('REGISTRATION_CHANGED_BY_OTHER_PROCESS')
        winreg.DeleteKey(winreg.HKEY_CURRENT_USER,key)

def launcher(tmp_path,name,module,extra=''):
    path=tmp_path/(name+'.cmd')
    path.write_text('@echo off\r\nchcp 65001 >nul\r\ncd /d "'+str(ROOT.parent)+'"\r\n'+extra+
                    '"'+sys.executable+'" -m '+module+' %*\r\n',encoding='utf-8',newline='')
    return path

@pytest.mark.parametrize(('tool','mode'), [
    (tool, mode) for tool in ('columbia','rapido','rituals') for mode in ('success','expired','restart')
] + [('rituals','missing-channel'), ('rapido','post')])
def test_desktop(core,tmp_path,tool,mode):
    core['control']('receipts')
    cfg={'tool':tool,'mode':mode,'browser':os.environ.get('P4_TEST_BROWSER',r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'),
         'playwright':os.environ['P4_PLAYWRIGHT_MODULE'],'profile':str(tmp_path/'profile')}
    files={};hosts=[]
    if tool=='columbia':
        cfg['extension']=str(ROOT/'tools/columbia')
        for role,title,headers,row in [('brand','1017-1018社群选品',['SAP#','SAP Style','活动价'],['1234567001','1234567',100]),
                                       ('platform','Sheet0',['商品ID','商品编码','商品名称','SKUID','规格值','活动价'],['123','1234567','SYNTHETIC','456','001 黑色,M',100])]:
            book=Workbook();book.active.title=title;book.active.append(headers);book.active.append(row);path=tmp_path/(role+'.xlsx');book.save(path);files[role]=base64.b64encode(path.read_bytes()).decode()
        standard=hashlib.sha256(base64.b64decode(files['brand'])).hexdigest();cfg['files']=files
        logs=tmp_path/'brand-host';logs.mkdir();(logs/'日志').mkdir()
        exe=logs/'BrandReviewLogHost.exe';shutil.copy2(ROOT/'tools/columbia/validation/native-host-build/BrandReviewLogHost.exe',exe)
        hosts.append(('com.brandreview.logs',exe))
        archive_root=logs/'日志'
    elif tool=='rapido':
        extension=tmp_path/'rapido-extension'
        shutil.copytree(ROOT/'tools/rapido',extension,ignore=shutil.ignore_patterns('*.exe','validation','日志'))
        manifest=json.loads((extension/'manifest.json').read_text(encoding='utf-8'))
        cfg['extension']=str(extension)
        specs = [('price',['SPU','吊牌价','页面价'],['TEST001',100,80]),
                 ('backend',['款号','吊牌价','售价'],['TEST001',100,80])]
        if mode=='post':
            specs = [('price',['商品货号','销售价','促销价/换购价'],['TEST001',100,80]),
                     ('backend',['款号','SKU','吊牌价','促销价（元）'],['TEST001','001',100,80])]
        for role,columns,row in specs:
            book=Workbook();book.active.append(columns);book.active.append(row)
            path=tmp_path/(role+'.xlsx');book.save(path);files[role]=base64.b64encode(path.read_bytes()).decode()
        standard=hashlib.sha256(base64.b64decode(files['price'])).hexdigest();cfg['files']=files
        logs=tmp_path/'rapido-host';logs.mkdir()
        exe=logs/'RapidoReviewLogHost.exe';shutil.copy2(ROOT/'tools/rapido/RapidoReviewLogHost.exe',exe)
        hosts.append(('com.rapido.review.logs',exe))
        archive_root=logs/'日志'
    else:
        extension=tmp_path/'rituals-extension';shutil.copytree(ROOT/'tools/rituals/extension/dist',extension)
        manifest=json.loads((extension/'manifest.json').read_text(encoding='utf-8'));manifest['key']=json.loads((ROOT/'tools/columbia/manifest.json').read_text(encoding='utf-8'))['key'];(extension/'manifest.json').write_text(json.dumps(manifest))
        cfg['extension']=str(extension)
    manifest=json.loads((Path(cfg['extension'])/'manifest.json').read_text(encoding='utf-8'))
    digest=hashlib.sha256(base64.b64decode(manifest['key'])).digest()[:16];extension_id=''.join(chr(97+(b>>4))+chr(97+(b&15)) for b in digest);origin='chrome-extension://'+extension_id+'/'
    if tool=='rituals':
        sys.path[:0]=[str(ROOT/'tools/rituals/src'),str(ROOT/'tools/rituals/tests')]
        from rituals_audit.native import NativeService
        from test_native import imported_pdf,call
        from test_batch import standard_row,capture
        home=tmp_path/'localapp/RitualsPriceAudit';home.mkdir(parents=True);(home/'client.json').write_text(json.dumps({'allowed_origins':[origin],'device_id':'synthetic'}))
        archive_root=home
        native=NativeService(home,origin)
        try:
            doc=imported_pdf(native,name='synthetic-price-list.pdf');candidate=call(native,'pdf_select_pages',{'document_sha256':doc,'range':'2'})['candidates'][0]
            row=standard_row().model_dump(mode='json');row['source_regions']=candidate['regions']
            std=call(native,'confirm_standard',{'batch_id':'TEST-DESKTOP','documents':[doc],'selected_pages':{doc:[2]},'scope_attested':{doc:True},'page_reviews':{doc:[2]},'page_notes':{doc:{}},'rows':[row],'excluded_codes':{}})
            standard=call(native,'p4_standard_digest',{'standard_id':std['standard_id']})['p4_standard_sha256']
            cfg['payload']={'standard_id':std['standard_id'],'captures':[capture().model_dump(mode='json'),capture('wechat_shop').model_dump(mode='json')]}
            if mode=='missing-channel':cfg['payload']['captures'].pop()
            other_doc=imported_pdf(native, code='54321')
            cfg['unrelated_digest']=other_doc
        finally:native.close()
        cmd=launcher(tmp_path,'rituals','rituals_audit.native','set "LOCALAPPDATA='+str(tmp_path/'localapp')+'"\r\nset "PYTHONPATH='+str(ROOT/'tools/rituals/src')+';'+os.environ.get('PYTHONPATH','')+'"\r\n')
        hosts.append(('com.rituals.price_audit',cmd))
    root=tmp_path/'platform';app=create_app(core['url'],root,{'operator':'user'})
    with TestClient(app) as api:
        headers={'X-P4-Identity':'operator','Idempotency-Key':'desktop'}
        task=api.post('/api/p4/v1/tasks',headers=headers,json={'tool':tool,'brand_id':core['brand'],'shop_id':'synthetic','application_id':'p4-review','operation':'review','standard_sha256':standard}).json();tid=task['task_id'];cfg['task']=tid
        assert api.post(f'/api/p4/v1/tasks/{tid}/dispatch',headers=headers).status_code==200
    r=core['req'];rid=r('POST','/automation/resources',actor='service',expect=201,json={'enrollment_approval_ref':'p4-approval','resource_kind':'EMPLOYEE_AGENT','runtime_version':'1.0.0','capabilities':['review'],'idempotency_key':'enroll'})['resource_id'];core['control']('resource',ID=rid)
    r('POST',f'/automation/resources/{rid}/heartbeats',actor=rid,json={'resource_generation':1,'expected_revision':1,'event_id':'hb','runtime_version':'1.0.0','observed_at':now()})
    assignment=r('POST',f'/automation/resources/{rid}/claims',actor=rid,json={'resource_generation':1,'expected_revision':2,'idempotency_key':'claim'})['assignment']
    with ExitStack() as stack:
        resource=CoreClient(core['url'],rid,mode='local_synthetic');service=CoreClient(core['url'],'service',mode='local_synthetic');stack.callback(resource.close);stack.callback(service.close)
        agent=Agent(app.state.store,service);agent.begin_external(assignment,resource)
        TaskFileArchive(app.state.store).begin(tid)
        settings={'file_archive_identity':'user','archive_root':str(archive_root)}
        runtime=LocalRuntime({'mode':'local_synthetic','core_url':core['url'],'root':str(root),
                              'resource_identity':rid,'resource_id':rid,'tools':{tool:settings}})
        stack.callback(runtime.close)
        nativecfg=tmp_path/'native.json';nativecfg.write_text(json.dumps({'mode':'local_synthetic','core_url':core['url'],'root':str(root),'origins':{origin:tool},'archive_roots':{tool:str(archive_root)}}))
        hosts.append(('com.ops.p4.agent',launcher(tmp_path,'p4','p4.native_host --config "'+str(nativecfg)+'"')))
        for name,exe in hosts:
            host=tmp_path/(name+'.json');host.write_text(json.dumps({'name':name,'description':'P4 isolated synthetic test','path':str(exe),'type':'stdio','allowed_origins':[origin]}))
            if name in ('com.brandreview.logs','com.rapido.review.logs'):shutil.copy2(host,exe.parent/host.name)
            stack.enter_context(register(name,host))
        path=tmp_path/'browser.json';path.write_text(json.dumps(cfg))
        diagnostics=tmp_path/'browser.stderr.log'
        error_log=stack.enter_context(diagnostics.open('w',encoding='utf-8'))
        p=subprocess.Popen(['node',str(Path(__file__).with_name('browser.mjs')),str(path)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=error_log,text=True,encoding='utf-8')
        lines=Queue()
        def read_lines():
            for line in p.stdout:lines.put(line)
            lines.put(None)
        reader=threading.Thread(target=read_lines,daemon=True);reader.start()
        def read_report():
            try:line=lines.get(timeout=45)
            except Empty:
                raise AssertionError('Browser stage timed out: '+diagnostics.read_text(encoding='utf-8'))
            assert line,'Browser exited before report: '+diagnostics.read_text(encoding='utf-8')
            report=json.loads(line)
            with (tmp_path/'browser.reports.jsonl').open('a',encoding='utf-8') as log:log.write(line)
            return report
        try:
            first=read_report()
            if mode=='restart':assert first['reply']['ok'] is True,first
            if mode in ('expired','restart'):core['control']('expire',ID=assignment['execution_id'])
            p.stdin.write('continue\n');p.stdin.flush()
            if mode!='restart':
                result=read_report()
                print(json.dumps({'tool':tool,'mode':mode,'result':result}))
                if mode in ('success','post','missing-channel'):
                    assert result['reply']['ok'] is True,result
                    final=agent.finalize_external(tid,resource)
                    if mode=='missing-channel':
                        assert final['state']=='UNKNOWN' and final['review_outcome']=='UNKNOWN'
                        current=r('GET',f"/automation/executions/{assignment['execution_id']}?brand_id={core['brand']}",actor='service')
                        assert current['execution']['dispatch_state']=='OUTCOME_UNKNOWN'
                        assert current['error_code']=='LOCAL_REVIEW_INCOMPLETE'
                    else:assert final['state']=='COMPLETED' and final['review_outcome']=='PASS'
                else:assert result['reply']['ok'] is False,result
                p.stdin.write('continue\n');p.stdin.flush()
            reports=[read_report(),read_report()] if mode=='restart' else [read_report()]
            p.wait(timeout=30);reader.join(timeout=2)
            assert p.returncode==0,diagnostics.read_text(encoding='utf-8')
            last=reports[-1];print(json.dumps({'tool':tool,'mode':mode,'reports':reports}))
            if mode=='restart':
                assert reports[-2]['reply']['ok'] is False,reports
                assert '未协调' in reports[-2]['reply']['error'],reports
                assert last['reply']['ok'] is False and app.state.store.get(tid)['state']=='UNKNOWN',last
            elif mode in ('success','post'):assert last['reply']['result']['released'] is True,last
            elif mode=='expired':assert app.state.store.get(tid)['state']=='UNKNOWN'
            with TestClient(app) as api:
                observed=api.get('/api/p4/v1/tasks/'+tid,headers={'X-P4-Identity':'operator'});assert observed.status_code==200
                if mode in ('expired','restart'):
                    assert observed.json()['file_archive']['state']=='PENDING'
                    assert not observed.json()['file_archive']['output']['files']
            if mode in ('success','post','missing-channel'):
                with ExitStack() as delivery:
                    client=CoreClient(core['url'],'user',mode='local_synthetic');delivery.callback(client.close)
                    original=client.request
                    interrupted=set()
                    committed={}
                    def lose_first_output(method,path,**kwargs):
                        if method=='GET' and path in interrupted:
                            interrupted.remove(path)
                            raise httpx.ReadTimeout('synthetic lost receipt read')
                        reply=original(method,path,**kwargs)
                        if method=='POST' and path=='/files' and unquote(kwargs['files']['file'][0]) in ('完整结果.json','review-result.json') and not committed:
                            oid=kwargs['headers']['Operation-Id']
                            committed[oid]=reply['file_id'];interrupted.add(f'/operations/{oid}')
                            raise httpx.ReadTimeout('synthetic committed upload response loss')
                        return reply
                    client.request=lose_first_output
                    partial=runtime.external_archive(final,settings,client)
                    assert partial['state']=='PENDING' and committed,partial
                    recovered=runtime.retry_file_archive(tid)
                    assert runtime.retry_file_archive(tid)==recovered
                    assert recovered['output']['state']=='VERIFIED',recovered
                    output={f['operation_id']:f['file_id'] for f in recovered['output']['files']}
                    assert all(output[oid]==fid for oid,fid in committed.items())
                    if mode=='missing-channel':
                        assert recovered['state']=='PENDING' and recovered['inputs']['error']=='ARCHIVE_CAPTURE_INCOMPLETE'
                    else:
                        assert recovered['state']=='VERIFIED',recovered
                    for phase in ('inputs','output'):
                        for item in recovered[phase]['files']:
                            if item['file_id']:
                                raw=CoreFiles(client).authorized_download(final,item['file_id'],expected_size=item['size'],expected_sha256=item['sha256'])
                                assert hashlib.sha256(raw).hexdigest()==item['sha256']
                                if item['object_id'] in files:
                                    assert raw==base64.b64decode(files[item['object_id']])
                    if tool=='rituals':
                        assert cfg['unrelated_digest'] not in {f['sha256'] for f in recovered['inputs']['files']}
                        assert any(f['name']=='synthetic-price-list.pdf' for f in recovered['inputs']['files'])
                    with TestClient(app) as api:
                        observed=api.get('/api/p4/v1/tasks/'+tid,headers={'X-P4-Identity':'operator'})
                        observed.raise_for_status()
                        assert observed.json()['file_archive']==recovered
                    (tmp_path/'archive-results.json').write_text(
                        json.dumps({'tool':tool,'mode':mode,'review_outcome':final['review_outcome'],
                                    'task_id':tid,'archive':recovered},ensure_ascii=True,indent=2),encoding='utf-8')
        finally:
            if p.poll() is None:
                # Kill only this test's Node process tree, including its owned
                # Edge and Native Hosts. Daily browser processes are untouched.
                subprocess.run(['taskkill','/PID',str(p.pid),'/T','/F'],capture_output=True)
                p.wait(timeout=10)
            reader.join(timeout=2)

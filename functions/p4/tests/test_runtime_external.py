import base64,hashlib,json,shutil,subprocess,sys
from pathlib import Path
from datetime import datetime,timezone
import pytest
import threading
from queue import SimpleQueue
from fastapi.testclient import TestClient
from openpyxl import Workbook
from p4.platform import create_app
from p4.runtime import LocalRuntime
from p4.integration.engine_fixtures import run
ROOT=Path(__file__).resolve().parents[1]

def ritual_receipt(root):
    sys.path.extend([str(ROOT/'tools/rituals/src'),str(ROOT/'tools/rituals/tests')])
    from rituals_audit.native import NativeService
    from test_native import imported_pdf,call
    from test_batch import standard_row,capture
    root.mkdir();origin='chrome-extension://'+'a'*32+'/'
    (root/'client.json').write_text(json.dumps({'allowed_origins':[origin],'device_id':'synthetic'}))
    native=NativeService(root,origin)
    try:
        doc=imported_pdf(native);candidate=call(native,'pdf_select_pages',{'document_sha256':doc,'range':'2'})['candidates'][0]
        row=standard_row().model_dump(mode='json');row['source_regions']=candidate['regions']
        standard=call(native,'confirm_standard',{'batch_id':'TEST-P4','documents':[doc],'selected_pages':{doc:[2]},'scope_attested':{doc:True},'page_reviews':{doc:[2]},'page_notes':{doc:{}},'rows':[row],'excluded_codes':{}})
        return call(native,'inspect_batch',{'standard_id':standard['standard_id'],'captures':[capture().model_dump(mode='json'),capture('wechat_shop').model_dump(mode='json')]})
    finally:native.close()

@pytest.mark.parametrize('tool,revoke,archive',[
    ('rapido',False,False),('columbia',False,False),('rituals',False,False),
    ('rapido',True,False),('rapido',False,True),
])
def test_core_runtime_original_app_native_and_final_confirmation(core,tmp_path,tool,revoke,archive,monkeypatch):
    if archive:
        core['control']('receipts')
    standard=tmp_path/'standard.xlsx';book=Workbook();book.active.append(['SYNTHETIC']);book.save(standard)
    receipt=ritual_receipt(tmp_path/'rituals-native') if tool=='rituals' else None
    sha=receipt['p4_standard_sha256'] if receipt else hashlib.sha256(standard.read_bytes()).hexdigest()
    root=tmp_path/'platform';app=create_app(core['url'],root,{'operator':'user'})
    with TestClient(app) as api:
        headers={'X-P4-Identity':'operator','Idempotency-Key':'task'}
        response=api.post('/api/p4/v1/tasks',headers=headers,json={'tool':tool,'brand_id':core['brand'],'shop_id':'synthetic-shop','application_id':'p4-review','operation':'review','standard_sha256':sha});assert response.status_code==201,response.text
        tid=response.json()['task_id'];assert api.post(f'/api/p4/v1/tasks/{tid}/dispatch',headers=headers).status_code==200
        r=core['req'];rid=r('POST','/automation/resources',actor='service',expect=201,json={'enrollment_approval_ref':'p4-approval','resource_kind':'EMPLOYEE_AGENT','runtime_version':'1.0.0','capabilities':['review'],'idempotency_key':'enroll'})['resource_id'];core['control']('resource',ID=rid)
        origin='chrome-extension://'+'a'*32+'/'
        cfg=tmp_path/'p4-native.json'
        config={'mode':'local_synthetic','core_url':core['url'],'root':str(root),'origins':{origin:tool}}
        source=ROOT/'tools'/tool
        settings={'launch_url':'https://weisas-admin.baozun.com/' if tool=='rituals' else origin+('price-page.html' if tool=='rapido' else 'app.html')}
        if archive:
            archive_root=str(tmp_path/'old-native'/'日志')
            config['archive_roots']={tool:archive_root}
            settings.update(file_archive_identity='user',archive_root=archive_root)
        cfg.write_text(json.dumps(config))
        runtime=LocalRuntime({'mode':'local_synthetic','core_url':core['url'],'root':str(root),'resource_identity':rid,'resource_id':rid,'tools':{tool:settings}})
        def launch(info):
            assert tid in info['url']
            output=tmp_path/'report.json'
            if tool=='rituals':
                output.write_text(json.dumps(receipt),encoding='utf-8')
                cmd=['node',str(ROOT/'integration/rituals-original-link.mjs'),sys.executable,str(cfg),origin,tid,str(source/'extension/src/p4_link.ts'),str(output)]
            else:
                log=tmp_path/'old-native';log.mkdir();(log/'日志').mkdir()
                exe=log/('RapidoReviewLogHost.exe' if tool=='rapido' else 'BrandReviewLogHost.exe')
                shutil.copy2(source/('RapidoReviewLogHost.exe' if tool=='rapido' else 'validation/native-host-build/BrandReviewLogHost.exe'),exe)
                host='com.rapido.review.logs' if tool=='rapido' else 'com.brandreview.logs'
                (log/(host+'.json')).write_text(json.dumps({'name':host,'path':str(exe),'type':'stdio','allowed_origins':[origin]}))
                details=run(tool)['details'];output.write_text(json.dumps({'report':details} if tool=='rapido' else details),encoding='utf-8')
                cmd=['node',str(ROOT/'integration/original-ui-storage.mjs'),tool,str(source),str(exe),origin,sys.executable,str(cfg),tid,str(standard),str(output)]
                if archive:
                    cmd.append('archive')
            p=subprocess.run(cmd,capture_output=True,text=True,encoding='utf-8',timeout=30);assert p.returncode==0,p.stderr

        states_before_confirmation = []
        finalize = runtime.agent.finalize_external

        def observe_confirmation(task_id, lease):
            state = app.state.store.get(task_id)['state']
            if revoke:
                r('PUT', f"/employees/user/brands/{core['brand']}/modules/P4", json={
                    'active': False, 'expected_revision': 1, 'expected_brand_epoch': 1,
                    'reason': 'revoke during review',
                })
            states_before_confirmation.append(state)
            return finalize(task_id, lease)

        monkeypatch.setattr(runtime.agent, 'finalize_external', observe_confirmation)
        mailbox=SimpleQueue();launch_errors=[]
        def consume_launch():
            try:launch(mailbox.get(timeout=30))
            except BaseException as error:launch_errors.append(error)
        worker=threading.Thread(target=consume_launch,daemon=True);worker.start()
        try:
            if revoke:
                with pytest.raises(Exception):runtime.run_once(launch_mailbox=mailbox,external_timeout=30)
                task=app.state.store.get(tid);assert task['state']=='UNKNOWN' and task['review_outcome']=='UNKNOWN'
            else:
                final=runtime.run_once(launch_mailbox=mailbox,external_timeout=30);assert final['state']=='COMPLETED' and final['review_outcome']=='PASS'
                if archive:
                    snapshot=final['file_archive']
                    assert snapshot['state']=='VERIFIED',snapshot
                    assert {item['role'] for item in snapshot['inputs']['files']}=={'backend','price'}
                    assert {item['role'] for item in snapshot['output']['files']}=={'review_log','review_result'}
        finally:
            worker.join(timeout=30);runtime.close()
        assert not worker.is_alive() and not launch_errors,launch_errors
        assert states_before_confirmation == ['RESULT_SAVED']

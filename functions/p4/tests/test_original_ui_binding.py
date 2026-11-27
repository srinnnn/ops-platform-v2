import base64,hashlib,json,subprocess,sys,shutil
from pathlib import Path
import pytest
from openpyxl import Workbook
from p4.platform import Store
from p4.integration.engine_fixtures import run

@pytest.mark.parametrize('tool',['rapido','columbia'])
@pytest.mark.parametrize('changed_standard',[False,True])
def test_original_app_task_create_snapshot_finish_reaches_p4(tmp_path,tool,changed_standard):
    source=Path(__file__).resolve().parents[1]/'tools'/tool
    key=json.loads((source/'manifest.json').read_text(encoding='utf-8'))['key']
    h=hashlib.sha256(base64.b64decode(key)).digest()[:16]
    origin='chrome-extension://'+''.join(chr(97+(b>>4))+chr(97+(b&15)) for b in h)+'/'
    standard=tmp_path/'standard.xlsx';book=Workbook();book.active.append(['SYNTHETIC STANDARD']);book.active.append(['1234567','100']);book.save(standard)
    sha=hashlib.sha256(standard.read_bytes()).hexdigest()
    store=Store(tmp_path/'platform');t=store.create('user','one',{'tool':tool,'standard_sha256':('0'*64 if changed_standard else sha)})
    store.update({**t,'state':'RUNNING'},t['revision'])
    cfg=tmp_path/'p4-native.json';cfg.write_text(json.dumps({'mode':'local_synthetic','root':str(store.root),'origins':{origin:tool}}))
    native=tmp_path/'native';native.mkdir();(native/'日志').mkdir()
    exe=native/('RapidoReviewLogHost.exe' if tool=='rapido' else 'BrandReviewLogHost.exe')
    shutil.copy2(source/('RapidoReviewLogHost.exe' if tool=='rapido' else 'validation/native-host-build/BrandReviewLogHost.exe'),exe)
    host='com.rapido.review.logs' if tool=='rapido' else 'com.brandreview.logs'
    (native/(host+'.json')).write_text(json.dumps({'name':host,'type':'stdio','path':str(exe),'allowed_origins':[origin]}))
    details=run(tool)['details'];result=tmp_path/'result.json';result.write_text(json.dumps({'report':details} if tool=='rapido' else details),encoding='utf-8')
    script=Path(__file__).resolve().parents[1]/'integration/original-ui-storage.mjs'
    p=subprocess.run(['node',str(script),tool,str(source),str(exe),origin,sys.executable,str(cfg),t['task_id'],str(standard),str(result)],capture_output=True,text=True,encoding='utf-8',timeout=30)
    if changed_standard:
        assert p.returncode!=0
        assert store.get(t['task_id'])['state']=='RUNNING'
    else:
        assert p.returncode==0,p.stderr
        final=store.get(t['task_id']);assert final['state']=='COMPLETED' and final['review_outcome']=='PASS'
        record=json.loads((store.root/final['local_result']).read_bytes())
        assert set(record['details'])=={'local_run_id','local_result_sha256'}

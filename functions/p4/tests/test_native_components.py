import base64,hashlib,json,os,shutil,struct,subprocess
from pathlib import Path
import pytest

def frame(message):
    raw=json.dumps(message).encode();return struct.pack('<I',len(raw))+raw
@pytest.mark.parametrize('tool,exe,host', [('rapido','RapidoReviewLogHost.exe','com.rapido.review.logs'),('columbia','BrandReviewLogHost.exe','com.brandreview.logs')])
def test_original_logging_host_connection_and_disk_receipt(tmp_path,tool,exe,host):
    source=Path(os.environ['P4_ORIGINALS'])
    folder=source/('RAPIDO品牌复核工作台-v1.3.1/RAPIDO品牌复核工作台-v1.3.1' if tool=='rapido' else '哥伦比亚复核工具-浏览器插件-v2.5.1')
    key=json.loads((folder/'manifest.json').read_text(encoding='utf-8'))['key']
    h=hashlib.sha256(base64.b64decode(key)).digest()[:16]
    origin='chrome-extension://'+''.join(chr(97+(b>>4))+chr(97+(b&15)) for b in h)+'/'
    # Exercise the newly supplied source build, not just the old release EXE.
    built=Path(__file__).resolve().parents[1]/'tools'/tool/('RapidoReviewLogHost.exe' if tool=='rapido' else 'validation/native-host-build/BrandReviewLogHost.exe')
    target=tmp_path/exe;shutil.copy2(built,target);(tmp_path/'日志').mkdir()
    (tmp_path/(host+'.json')).write_text(json.dumps({'name':host,'type':'stdio','path':str(target),'allowed_origins':[origin]}),encoding='utf-8')
    p=subprocess.run([str(target),origin],input=frame({'id':1,'op':'ping','path':[]}),capture_output=True,timeout=15,check=True)
    reply=json.loads(p.stdout[4:]);assert reply['result']['protocol']==1
    # Test actual transactional native write protocol, without touching source logs.
    p=subprocess.Popen([str(target),origin],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    def rpc(message):
        p.stdin.write(frame(message));p.stdin.flush()
        header=p.stdout.read(4);assert len(header)==4
        reply=json.loads(p.stdout.read(struct.unpack('<I',header)[0]));assert 'error' not in reply,reply
        return reply['result']
    try:
        rpc({'id':0,'op':'directory','path':['2026-11-11_00-00-00_复核任务_abcd1234'],'create':True})
        path=['2026-11-11_00-00-00_复核任务_abcd1234','完整结果.json']
        rpc({'id':1,'op':'file','path':path,'create':True})
        token=rpc({'id':2,'op':'begin','path':path,'keep':False})['token']
        rpc({'id':3,'op':'write','path':path,'token':token,'data':base64.b64encode(b'{"synthetic":true}').decode()})
        rpc({'id':4,'op':'commit','path':path,'token':token})
        assert json.loads((tmp_path/'日志/2026-11-11_00-00-00_复核任务_abcd1234/完整结果.json').read_bytes())=={'synthetic':True}
    finally:
        p.stdin.close();p.wait(timeout=10)

def test_native_unapproved_origin_rejected(tmp_path):
    cfg=tmp_path/'client.json';cfg.write_text(json.dumps({'mode':'local_synthetic','root':str(tmp_path/'data'),'origins':{}}))
    import sys
    p=subprocess.run([sys.executable,'-m','p4.native_host','--config',str(cfg),'chrome-extension://'+'a'*32+'/'],capture_output=True,timeout=10)
    assert p.returncode!=0 and not (tmp_path/'data').exists()

@pytest.mark.parametrize('parent',['0','394634'])
def test_native_chromium_windows_launch_argument(tmp_path,parent):
    import sys
    origin='chrome-extension://'+'a'*32+'/'
    cfg=tmp_path/'client.json';cfg.write_text(json.dumps({'mode':'local_synthetic','root':str(tmp_path/'data'),'origins':{origin:'rapido'}}))
    p=subprocess.run([sys.executable,'-m','p4.native_host','--config',str(cfg),origin,'--parent-window='+parent],input=frame({'op':'health'}),capture_output=True,timeout=15)
    assert p.returncode==0,p.stderr
    assert json.loads(p.stdout[4:])['result']['scope']=='LOCAL_SYNTHETIC_ONLY'

def test_rituals_native_connection_and_audit_receipt(tmp_path):
    import sys
    sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools/rituals/src'))
    from rituals_audit.native import NativeService
    from rituals_audit.local_audit import LocalAudit
    origin='chrome-extension://'+'a'*32+'/'
    (tmp_path/'client.json').write_text(json.dumps({'allowed_origins':[origin],'device_id':'synthetic-device'}))
    service=NativeService(tmp_path,origin)
    try:
        assert service.handle({'id':'health','op':'health','payload':{}})['storage']=='local'
        receipt=service.handle({'id':'event','op':'queue_event','payload':{'event_id':'synthetic-event-1234','event_type':'client.event'}})
        assert receipt['persisted'] is True
    finally:service.audit.db.close()

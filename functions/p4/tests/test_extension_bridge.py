import json,subprocess,sys
from pathlib import Path
import pytest
from p4.platform import Store

@pytest.mark.parametrize('tool',['rapido','rituals','columbia'])
def test_javascript_to_native_process_and_disk(tmp_path,tool):
    store=Store(tmp_path/'data')
    t=store.create('user','task',{'tool':tool,'standard_sha256':'a'*64})
    store.update({**t,'state':'RUNNING'},t['revision'])
    origin='chrome-extension://'+'a'*32+'/'
    cfg=tmp_path/'native.json';cfg.write_text(json.dumps({'mode':'local_synthetic','root':str(tmp_path/'data'),'origins':{origin:tool}}))
    base=Path(__file__).resolve().parents[1]
    p=subprocess.run(['node',str(base/'integration/bridge-roundtrip.mjs'),sys.executable,str(cfg),origin,json.dumps({k:t[k] for k in ('task_id','tool','standard_sha256')}),str(base/'extension-bridge.js')],capture_output=True,text=True,timeout=30)
    assert p.returncode==0,p.stderr
    assert json.loads(p.stdout)['persisted'] is True
    saved=store.get(t['task_id']);assert saved['review_outcome']=='PASS'
    assert (tmp_path/'data'/saved['local_result']).exists()

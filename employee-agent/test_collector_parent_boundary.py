"""Exercise only packaged parent sources, with server imports forbidden at runtime."""
import ast
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import build
import p4_components


class ParentCollectorBoundaryTests(unittest.TestCase):
    def test_bundler_searches_the_checked_collector_set_only(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            spec = build.parent_spec(root, root / 'native-source', root / 'p4-components')
            parsed = ast.parse(spec.read_text(encoding='utf-8'))
            analysis = next(n for n in ast.walk(parsed) if isinstance(n, ast.Call)
                            and isinstance(n.func, ast.Name) and n.func.id == 'Analysis')
            paths = ast.literal_eval(next(k.value for k in analysis.keywords if k.arg == 'pathex'))
            self.assertIn(str(root / 'p4-components'), paths)
            self.assertNotIn(str(build.ROOT.parent / 'functions'), paths)

    def test_packaged_sources_execute_all_four_collectors_without_server_packages(self):
        files=build.p4_assets()
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            for name,raw in files.items():
                target=root/name;target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(raw)
            script=r'''
import importlib,json,io,runpy,sys,time
from pathlib import Path
from types import SimpleNamespace
root=Path(sys.argv[1]);sys.path.insert(0,str(root))
denied=('fastapi','starlette','uvicorn','pydantic','pydantic_core','openpyxl','pandas',
 'p4.platform','p4.agent','p4.adapters','p4.runtime','p4.collection_schema','p4.review_result_schema',
 'p4.web_authority','p4.web_employee','p4.bape_stop_receipts')
class Block:
 def find_spec(self,name,*args):
  if any(name==prefix or name.startswith(prefix+'.') for prefix in denied):raise RuntimeError('FORBIDDEN_PARENT_IMPORT:'+name)
sys.meta_path.insert(0,Block())
manifest=json.loads((root/'component-manifest.json').read_text())
for path in manifest['files']:
 if path.startswith('p4/') and path.endswith('.py') and not path.endswith('/__init__.py'):
  importlib.import_module(path[:-3].replace('/','.'))
from p4.collector_transport import CollectorSession
from p4.native_host import DeviceCollectorProxy
for tool in ('rapido','columbia','rituals'):
 bridge=SimpleNamespace(tid='task-'+tool,tool=tool,verify_lease=lambda:None,context=lambda:{'records':[]})
 channel=root/(tool+'.json')
 with CollectorSession(bridge,channel) as session:
  assert DeviceCollectorProxy(channel,tool).handle({'op':'collector_context','task_id':bridge.tid})=={'records':[]}
 assert session.stop_facts=={'closed':True,'active_operations':0} and not channel.exists()
# Reuse the existing synthetic export backend, not a business engine or ASGI app.
h=runpy.run_path(sys.argv[2]);state=root/'bape-state';state.mkdir();h['contract'](state)
value=h['runtime'](state)
from p4.bape_client_runtime import serve_bape_client
import httpx
prefix=h['PREFIX'];headers={'Authorization':'Bearer '+h['TOKEN'],'Idempotency-Key':h['TID']}
with serve_bape_client(value,h['TOKEN']) as origin,httpx.Client(base_url=origin,trust_env=False) as client:
 assert client.get(prefix+'/status',headers=headers).status_code==200
 assert client.post(prefix+'/captures',json={'task_id':h['TID'],'p4_execution':h['SCOPE']},headers=headers).status_code==200
 assert client.get(prefix+'/captures/'+h['TID'],headers=headers).json()['phase']=='COMPLETE'
 assert client.get(prefix+'/captures/'+h['TID']+'/content',headers=headers).content.startswith(b'PK')
 for _ in range(100):
  reply=client.post(prefix+'/p4-stop-receipts',json={**h['SCOPE'],'local_run_id':h['TID']},headers=headers)
  if reply.status_code==200:break
  assert reply.status_code==409;time.sleep(.01)
 else:raise AssertionError('NO_STOP_RECEIPT')
 assert reply.json()['payload']['control_channel']=='CLOSED'
assert value.closed and value.backend.context is None
assert not [name for name in sys.modules if any(name==prefix or name.startswith(prefix+'.') for prefix in denied)]
print('FOUR_PARENT_COLLECTORS_NO_SERVER_OR_ENGINE')
'''
            test=build.ROOT.parent/'functions/p4/tests/test_bape_client_runtime.py'
            result=subprocess.run([sys.executable,'-B','-c',script,str(root),str(test)],capture_output=True,text=True,timeout=30)
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertIn('FOUR_PARENT_COLLECTORS_NO_SERVER_OR_ENGINE',result.stdout)

    def test_fixed_closure_rejects_new_legacy_or_server_import(self):
        source=build.ROOT.parent/'functions'
        for injected in ('from .platform import Store','from fastapi import FastAPI','from .collection_schema import Collection'):
            with self.subTest(injected=injected),patch('pathlib.Path.read_bytes',autospec=True) as read:
                # Use the unpatched filesystem method to inject one source only.
                read.side_effect=lambda path: (path.open('rb').read()+('\n'+injected+'\n').encode() if path==source/'p4/brand_capture_bridge.py' else path.open('rb').read())
                with self.assertRaisesRegex(RuntimeError,'父闭包'):build.p4_assets()

    def test_prepared_input_stays_only_in_original_af_function_not_parent_payload(self):
        files=build.p4_assets()
        self.assertNotIn('p4/tools/anf/anf/prepared_input.py',files)
        source=build.ROOT.parent/'functions/p4/pilot_worker.py'
        original_read=Path.read_bytes
        for injected in ('from .tools.anf.anf.prepared_input import prepared_binding',
                         'def unrelated_parent_path():\n    from .tools.anf.anf.prepared_input import prepared_binding'):
            with self.subTest(injected=injected),patch('pathlib.Path.read_bytes',autospec=True) as read:
                read.side_effect=lambda path: (original_read(path)+('\n'+injected+'\n').encode() if path==source else original_read(path))
                with self.assertRaisesRegex(RuntimeError,'父闭包'):build.p4_assets()

    def test_self_check_and_assembly_use_exactly_the_same_parent_module_set(self):
        files=build.p4_assets()
        self.assertEqual(set(p4_components.collector_python_files()),{p for p in files if p.startswith('p4/') and p.endswith('.py')})
        self.assertNotIn('p4/runtime.py',files)
        import source_candidate
        closure=source_candidate._functions_closure(build.ROOT.parent/'functions')
        self.assertEqual(set(closure),{'functions/'+name for name in source_candidate.AF_HCO_FILES})
        self.assertEqual(len(closure),30)

    def test_shared_primitives_keep_original_public_exports(self):
        sys.path.insert(0,str(build.ROOT.parent/'functions'))
        from p4 import core_files,platform,web_employee,web_authority
        for module,names in ((platform,('canonical','digest')),(web_employee,('_id','_json')),(web_authority,('https_origin',))):
            for name in names:self.assertIs(getattr(module,name),getattr(core_files,name))


if __name__=='__main__':unittest.main()

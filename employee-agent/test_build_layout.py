"""Exercise the emitted standard spec without building or installing a binary."""
from hashlib import sha256
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import build


class BuildLayoutTests(unittest.TestCase):
    def test_one_analysis_pyz_runtime_and_only_thin_manifest_increment(self):
        with tempfile.TemporaryDirectory() as temp:
            out=Path(temp);runtime=out/'python.dll';runtime.write_bytes(b'synthetic-runtime')
            components=out/'components';components.mkdir();entry=components/'component-manifest.json';entry.write_bytes(b'{}')
            node={'sha256':'14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623','size':99_791_176}
            spec=build.shared_runtime_spec(out,components,node)
            calls=[];analyses=[];pyz=object()
            def analysis(*args,**kwargs):
                analyses.append((args,kwargs))
                return SimpleNamespace(pure=[],scripts=['original-scripts'],binaries=[('python312.dll',str(runtime),'BINARY'),('_ssl.pyd',str(runtime),'EXTENSION')],
                    datas=[('p4-components/component-manifest.json',str(entry),'DATA')])
            def exe(*args,**kwargs):
                calls.append((args,kwargs))
                path=out/(kwargs['name']+'.exe');path.write_bytes(b'synthetic-'+kwargs['name'].encode())
                return SimpleNamespace(name=str(path))
            collected=[]
            with patch('PyInstaller.utils.hooks.collect_all',return_value=([],[],[])):
                exec(compile(spec.read_text(encoding='utf-8'),str(spec),'exec'),
                     {'Analysis':analysis,'PYZ':lambda pure:pyz,'EXE':exe,'COLLECT':lambda *args,**kwargs:collected.append((args,kwargs))})
            self.assertEqual(len(analyses),1);self.assertEqual(len(calls),2);self.assertEqual(len(collected),1)
            self.assertIs(calls[0][0][0],pyz);self.assertIs(calls[1][0][0],pyz)
            self.assertTrue(calls[0][1]['exclude_binaries'])
            extras=calls[1][0][-1]
            self.assertEqual([row[0] for row in extras],['payload/agent.exe','payload/installation-files.json'])
            record=json.loads((out/'installation-files.json').read_text(encoding='utf-8'))
            self.assertEqual(record['files']['_internal/python312.dll'],{'sha256':sha256(runtime.read_bytes()).hexdigest(),'size':len(runtime.read_bytes())})
            self.assertEqual(record['files']['_internal/_ssl.pyd'],record['files']['_internal/python312.dll'])
            self.assertEqual(record['optional_files'],{'_internal/playwright/driver/node.exe':node})
            self.assertNotIn('_internal/playwright/driver/node.exe',record['files'])
            self.assertEqual(record['sha256'],sha256((out/'agent.exe').read_bytes()).hexdigest())
            self.assertEqual(collected[0][1]['name'],'app')

    def test_standard_extension_allowed_but_symbolic_link_kind_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            out=Path(temp);spec=build.shared_runtime_spec(out,out/'components',{'sha256':'0'*64,'size':1})
            thin=out/'thin.exe';thin.write_bytes(b'thin')
            analysis=SimpleNamespace(pure=[],scripts=[],binaries=[('linked.dll','outside-target','SYMLINK')],datas=[])
            with patch('PyInstaller.utils.hooks.collect_all',return_value=([],[],[])),self.assertRaisesRegex(RuntimeError,'普通文件'):
                exec(compile(spec.read_text(encoding='utf-8'),str(spec),'exec'),
                    {'Analysis':lambda *args,**kwargs:analysis,'PYZ':lambda *args:object(),
                     'EXE':lambda *args,**kwargs:SimpleNamespace(name=str(thin)),'COLLECT':lambda *args,**kwargs:None})


if __name__=='__main__':unittest.main()

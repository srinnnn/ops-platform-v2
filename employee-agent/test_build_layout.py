"""Exercise the emitted standard spec without building or installing a binary."""
from hashlib import sha256
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import build


class BuildLayoutTests(unittest.TestCase):
    def test_parent_standard_onedir_contains_components_and_original_theme(self):
        with tempfile.TemporaryDirectory() as temp:
            out=Path(temp);spec=build.parent_spec(out,out/'source',out/'components');calls=[]
            analysis=SimpleNamespace(pure=[],scripts=['original'],binaries=[],datas=[])
            def make_exe(*args,**kw):calls.append((args,kw));return object()
            with patch('PyInstaller.utils.hooks.collect_all',return_value=([],[],[])):
                exec(compile(spec.read_text(encoding='utf-8'),str(spec),'exec'),{'Analysis':lambda *a,**kw:analysis,'PYZ':lambda a:object(),
                    'EXE':make_exe,'COLLECT':lambda *a,**kw:calls.append((a,kw))})
            self.assertEqual(len(calls),2);self.assertTrue(calls[0][1]['exclude_binaries']);self.assertEqual(calls[1][1]['name'],'app')
            text=spec.read_text(encoding='utf-8')
            self.assertIn('p4-components',text);self.assertIn('assets',text);self.assertIn('backend/docs',text)
            self.assertIn('hookspath',text);self.assertIn('client_layout',text);self.assertNotIn('onefile',text)

    def test_standard_extension_remains_allowed_but_symlink_toc_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            out=Path(temp);spec=build.parent_spec(out,out/'source',out/'components')
            for kind in ('EXTENSION','SYMLINK'):
                analysis=SimpleNamespace(pure=[],scripts=[],binaries=[('_ssl.pyd','source',kind)],datas=[])
                scope={'Analysis':lambda *a,**kw:analysis,'PYZ':lambda a:object(),'EXE':lambda *a,**kw:object(),'COLLECT':lambda *a,**kw:None}
                with patch('PyInstaller.utils.hooks.collect_all',return_value=([],[],[])):
                    if kind=='EXTENSION':exec(compile(spec.read_text(encoding='utf-8'),str(spec),'exec'),scope)
                    else:
                        with self.assertRaisesRegex(RuntimeError,'普通文件'):exec(compile(spec.read_text(encoding='utf-8'),str(spec),'exec'),scope)

    def test_record_covers_raw_node_as_required_without_optional_overlap(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);(root/'_internal').mkdir();(root/'agent.exe').write_bytes(b'thin');(root/'_internal/_ssl.pyd').write_bytes(b'extension')
            node=root/'_internal/playwright/driver/node.exe';node.parent.mkdir(parents=True);raw=b'synthetic-raw-node';node.write_bytes(raw)
            with patch('browser_control._NODE_SHA256',sha256(raw).hexdigest()),patch.object(build,'_NODE_BYTES',len(raw)):
                record=build.installation_record(root)
            self.assertEqual(set(record['files']),{'agent.exe','_internal/_ssl.pyd','_internal/playwright/driver/node.exe'})
            self.assertEqual(record['files']['_internal/_ssl.pyd'],{'size':9,'sha256':sha256(b'extension').hexdigest()})
            self.assertEqual(record['files']['_internal/playwright/driver/node.exe'],{'size':len(raw),'sha256':sha256(raw).hexdigest()})
            self.assertEqual(record['optional_files'],{})
            from client_layout import verify_layout
            verify_layout(root,record)

    def test_parent_analysis_rejects_framework_dll_and_unknown_p4_module(self):
        with tempfile.TemporaryDirectory() as temp:
            out=Path(temp);spec=build.parent_spec(out,out/'source',out/'components')
            for pure,binaries,rejected in [
                ([('p4.tools','namespace','PYMODULE'),('p4.tools.bape.client_collector.price_browser','source','PYMODULE')],[],False),
                ([('fastapi.routing','source','PYMODULE')],[],True),
                ([('p4.brand_engines','source','PYMODULE')],[],True),
                ([],[('pydantic_core/_pydantic_core.pyd','source','EXTENSION')],True),
            ]:
                analysis=SimpleNamespace(pure=pure,scripts=[],binaries=binaries,datas=[])
                scope={'Analysis':lambda *a,**kw:analysis,'PYZ':lambda a:object(),'EXE':lambda *a,**kw:object(),'COLLECT':lambda *a,**kw:None}
                with patch('PyInstaller.utils.hooks.collect_all',return_value=([],[],[])):
                    if rejected:
                        with self.assertRaisesRegex(RuntimeError,'parent contains'):exec(compile(spec.read_text(encoding='utf-8'),str(spec),'exec'),scope)
                    else:exec(compile(spec.read_text(encoding='utf-8'),str(spec),'exec'),scope)

    def run_node_hook(self,node):
        with patch.dict(os.environ,PYI_PLAYWRIGHT_NODE=str(node)),patch('PyInstaller.utils.hooks.collect_data_files',return_value=[]) as collect,patch('PyInstaller.utils.hooks.copy_metadata',return_value=[]):
            result=runpy.run_path(str(build.ROOT/'packaging/hooks/hook-playwright.sync_api.py'))
            self.assertIn('driver/node.exe',collect.call_args.kwargs['excludes'])
            return result

    def test_real_locked_raw_node_is_the_only_hook_input_and_is_not_recompressed(self):
        node=build.prepare_parent_node()
        self.assertEqual(node.name,'node.exe');self.assertEqual(node.stat().st_size,99_791_176)
        self.assertEqual(build.digest(node),'14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623')
        self.assertEqual(self.run_node_hook(node)['datas'],[(str(node),'playwright/driver')])

    def test_actual_wrong_node_size_hash_and_hardlink_are_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);node=root/'driver/node.exe';node.parent.mkdir();node.write_bytes(b'wrong')
            fake=SimpleNamespace(__file__=str(root/'__init__.py'))
            with patch.dict(sys.modules,playwright=fake):
                with self.assertRaisesRegex(ValueError,'PARENT_BROWSER_RUNTIME_CHANGED'):build.prepare_parent_node()
                with self.assertRaisesRegex(RuntimeError,'verified browser runtime'):self.run_node_hook(node)
                with node.open('wb') as stream:stream.truncate(99_791_176)
                with self.assertRaisesRegex(ValueError,'PARENT_BROWSER_RUNTIME_CHANGED'):build.prepare_parent_node()
                with self.assertRaisesRegex(RuntimeError,'integrity mismatch'):self.run_node_hook(node)
                link=root/'linked.exe';os.link(node,link)
                with self.assertRaisesRegex(ValueError,'PARENT_BROWSER_RUNTIME_CHANGED'):build.prepare_parent_node()
                with self.assertRaisesRegex(RuntimeError,'verified browser runtime'):self.run_node_hook(node)

    def test_missing_raw_node_cannot_be_replaced_with_an_xz_file(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);driver=root/'_internal/playwright/driver';driver.mkdir(parents=True)
            (root/'agent.exe').write_bytes(b'thin')
            for compressed in (False,True):
                if compressed:(driver/'node.exe.xz').write_bytes(b'not-a-raw-node')
                with self.assertRaisesRegex(ValueError,'PARENT_BROWSER_RUNTIME_CHANGED'):build.installation_record(root)

if __name__=='__main__':unittest.main()

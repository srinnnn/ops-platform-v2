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

    def test_record_covers_every_runtime_and_only_exact_optional_node(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);(root/'_internal').mkdir();(root/'agent.exe').write_bytes(b'thin');(root/'_internal/_ssl.pyd').write_bytes(b'extension')
            record=build.installation_record(root)
            self.assertEqual(set(record['files']),{'agent.exe','_internal/_ssl.pyd'})
            self.assertEqual(record['files']['_internal/_ssl.pyd'],{'size':9,'sha256':sha256(b'extension').hexdigest()})
            self.assertEqual(record['optional_files'],{'_internal/playwright/driver/node.exe':{
                'size':99_791_176,'sha256':'14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623'}})

if __name__=='__main__':unittest.main()

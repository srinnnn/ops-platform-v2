"""Exercise native build wiring with a fake compiler, without producing an EXE."""
from pathlib import Path
from hashlib import sha256
import tempfile
import unittest
from unittest.mock import patch
import native_review_build as native
import build


class NativeThemeBuildTests(unittest.TestCase):
    def test_source_export_retains_same_main_theme_and_logo_bytes(self):
        import source_candidate as source
        from zipfile import ZipFile
        with tempfile.TemporaryDirectory() as folder:
            output=Path(folder)/'source'
            result=source.build_source_candidate(output)
            # The public builder returns its actual manifest; inspect the real archive.
            archives=list(output.glob('*.zip'))
            self.assertEqual(len(archives),1)
            with ZipFile(archives[0]) as archive:
                for name in ('desktop_theme.py','assets/baozun-rsc.png','assets/baozun-rsc.ico'):
                    matches=[path for path in archive.namelist() if path.endswith('employee-agent/'+name)]
                    self.assertEqual(len(matches),1)
                    self.assertEqual(archive.read(matches[0]),(native.ROOT/name).read_bytes())
                for name in ('packaging_limits.py', 'packaging/build_compact_installer.py',
                             'packaging/native_setup_entry.py', 'packaging/slim_transport.py'):
                    self.assertEqual(archive.read('employee-agent/'+name),(native.ROOT/name).read_bytes())

    def test_same_main_theme_and_logo_reach_new_parent_and_manifest(self):
        with tempfile.TemporaryDirectory() as folder:
            out=Path(folder)/'candidate';calls=[]
            def assemble(path,**kwargs):
                path.mkdir();(path/native.MANIFEST).write_text('{"files":[]}')
                code=path/'code/functions/p4/review_acceptance.py';code.parent.mkdir(parents=True);code.write_bytes(b'SYNTHETIC_FIXED_AF700_CODE')
                return 'a'*64
            raw_node=b'synthetic-raw-node'
            def node():path=out/'node.exe';path.write_bytes(raw_node);return path
            def compile(argv,**kwargs):
                calls.append(argv)
                spec=Path(argv[-1]).read_text(encoding='utf-8')
                self.assertIn('icon='+repr(str(native.ROOT/'assets/baozun-rsc.ico')),spec)
                self.assertIn('assets',spec);self.assertIn('p4-components',spec)
                self.assertEqual((out/'native-source/assets/baozun-rsc.png').read_bytes(),(native.ROOT/'assets/baozun-rsc.png').read_bytes())
                layout=out/'client/app';(layout/'_internal').mkdir(parents=True)
                (layout/'agent.exe').write_bytes(b'SYNTHETIC_NOT_EXECUTABLE');(layout/'_internal/python312.dll').write_bytes(b'fixture')
                driver=layout/'_internal/playwright/driver';driver.mkdir(parents=True);(driver/'node.exe').write_bytes(raw_node)
                self.assertEqual(kwargs['env']['PYI_PLAYWRIGHT_NODE'],str(out/'node.exe'))
                self.assertNotIn('PYI_PLAYWRIGHT_NODE_XZ',kwargs['env'])
            with patch.object(native,'assemble_review_payload',side_effect=assemble),patch.object(native,'verify_payload'),patch.object(native,'apply_approval',return_value='a'*64),patch.object(native,'verify_approved_payload',return_value={'files':[{'path':'code/functions/p4/review_acceptance.py'}]}),patch.object(native,'preserved_af_provenance',return_value={'kind':'UNIT_TEST_ONLY'}),patch.object(native.subprocess,'run',side_effect=compile),patch.object(build,'verify_locked_versions',return_value={'fixture':'locked'}),patch.object(build,'prepare_parent_node',side_effect=node),patch.object(build,'p4_assets',return_value={'component-manifest.json':b'{"files":{}}'}),patch.object(build,'_NODE_BYTES',len(raw_node)),patch('browser_control._NODE_SHA256',sha256(raw_node).hexdigest()):
                manifest=native.build_native_review(out)
            from zipfile import ZipFile
            with ZipFile(out/'source-snapshot.zip') as archive:
                self.assertEqual(archive.read('af-child/functions/p4/review_acceptance.py'),b'SYNTHETIC_FIXED_AF700_CODE')
                self.assertIn('af-child/package-manifest.json',archive.namelist())
                self.assertIn('af-child-source-proof.json',archive.namelist())
                self.assertNotIn('af-child-m9-source-proof.json',archive.namelist())
                self.assertEqual(archive.read('af-child-source-proof.json'),native.PRESERVED_AF_PROOF.read_bytes())
            self.assertEqual(manifest['af_payload_source'],{'kind':'UNIT_TEST_ONLY'})
            self.assertEqual(len(calls),1);self.assertFalse(manifest['delivery_acceptance']);self.assertIsNone(manifest['installer_sha256'])
            self.assertEqual(manifest['installed_optional_bytes'],0)
            self.assertEqual(manifest['installed_bytes'],manifest['installed_base_bytes'])
            for name in ('desktop_theme.py','assets/baozun-rsc.png'):
                self.assertEqual(manifest['parent_source_files'][name],sha256((native.ROOT/name).read_bytes()).hexdigest())


if __name__=='__main__':unittest.main()

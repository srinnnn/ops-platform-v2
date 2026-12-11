"""Fixed M10 payload assembly; no compiler, installed client, merchant or registry."""
from hashlib import sha256
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import native_review_build as native
import source_candidate as source


class PreservedAFBuildTests(unittest.TestCase):
    def synthetic(self,root):
        names=['runtime/python.exe','code/employee-agent/review_child.py',
               *['code/functions/'+p for p in sorted(source.AF_HCO_FILES)],'code/functions/p4/review_acceptance.py']
        names.extend('vendor/fixture-%04d'%i for i in range(1158-len(names)))
        rows=[]
        for name in names:
            target=root/name;target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(name.encode())
            rows.append({'path':name,'bytes':target.stat().st_size,'sha256':sha256(target.read_bytes()).hexdigest()})
        manifest={'format_version':1,'mode':'NATIVE_REVIEW_CHILD_CANDIDATE','portal_origin':'https://rscsiyu-sit.baozun.com','playwright':'1.65.3','playwright_overlay_wheel_sha256':'679ef01e2b5af0d46338945614abb1d9243bba6c89a541ea1683140f25582cb4','functions_delivery':'AF_HCO_REVIEW_ONLY','files':rows}
        raw=json.dumps(manifest).encode();(root/native.MANIFEST).write_bytes(raw)
        return sha256(raw).hexdigest()

    def test_production_assembles_complete_original_m10_bytes_without_main_functions(self):
        with tempfile.TemporaryDirectory(prefix='ops-m10-build-test-',dir='D:/AI_DEV/artifacts/ops-platform-v2') as temp:
            output=Path(temp)/'payload'
            with patch.object(source,'_functions_closure',side_effect=AssertionError('must not rebuild old AF')):
                digest=native.assemble_review_payload(output)
            self.assertEqual(digest,'b9923ea22b75ea10e7e93f76dc3ac79da88948caf575dfd45e8abf283cf0b2a4')
            value=source.assert_preserved_review_payload(output)
            proof=json.loads((native.PRESERVED_AF_ARTIFACT/'input-proof.json').read_bytes())
            self.assertEqual(len(value['files']),1158)
            for entry in value['files']:
                if entry['path'].startswith('code/'):
                    self.assertEqual(entry['sha256'],proof['source_sha256'][entry['path'].removeprefix('code/')])
                self.assertEqual((output/entry['path']).read_bytes(),(native.PRESERVED_AF_PAYLOAD/entry['path']).read_bytes())
            self.assertEqual((output/native.MANIFEST).read_bytes(),(native.PRESERVED_AF_PAYLOAD/native.MANIFEST).read_bytes())
            self.assertEqual(native.preserved_af_provenance()['kind'],'VERIFIED_M10_ARTIFACT')
            with self.assertRaises(FileExistsError):native.assemble_review_payload(output)

    def test_missing_tampered_extra_and_hardlink_inputs_are_rejected_before_copy(self):
        with tempfile.TemporaryDirectory(prefix='ops-m10-negative-',dir='D:/AI_DEV/artifacts/ops-platform-v2') as temp:
            folder=Path(temp);root=folder/'synthetic-test-only';root.mkdir();digest=self.synthetic(root)
            target=root/'vendor/fixture-0000';raw=target.read_bytes()
            with patch.object(source,'PRESERVED_AF_MANIFEST',digest),patch.object(native,'PRESERVED_AF_PAYLOAD',root):
                for kind in ('missing','same-size','extra','hardlink'):
                    with self.subTest(kind=kind):
                        if kind=='missing':target.unlink()
                        elif kind=='same-size':target.write_bytes(b'x'*len(raw))
                        elif kind=='extra':(root/'unknown.exe').write_bytes(b'unknown')
                        else:os.link(target,folder/'hardlink')
                        with self.assertRaises(ValueError):native.assemble_review_payload(folder/'must-not-exist')
                        self.assertFalse((folder/'must-not-exist').exists())
                        if kind in ('missing','same-size'):target.write_bytes(raw)
                        elif kind=='extra':(root/'unknown.exe').unlink()
                        else:(folder/'hardlink').unlink()

    def test_synthetic_fixture_uses_only_explicit_test_launcher_path(self):
        with patch.object(native,'_assemble_fixture_review_payload',return_value='test-only') as fixture,patch.object(native,'assert_preserved_review_payload',side_effect=AssertionError('production')):
            self.assertEqual(native.assemble_review_payload(Path('unused'),fixture='synthetic-launcher.py'),'test-only')
            fixture.assert_called_once_with(Path('unused'),fixture='synthetic-launcher.py')


    def test_synthetic_launcher_derives_same_m10_base_and_cannot_pass_production_pin(self):
        with tempfile.TemporaryDirectory(prefix='ops-m10-fixture-',dir='D:/AI_DEV/artifacts/ops-platform-v2') as temp:
            folder=Path(temp);root=folder/'source';root.mkdir();digest=self.synthetic(root)
            launcher=folder/'fixture.py';launcher.write_bytes(b'# explicit synthetic test only')
            with patch.object(source,'PRESERVED_AF_MANIFEST',digest),patch.object(native,'PRESERVED_AF_PAYLOAD',root),patch.object(native,'preserved_af_provenance',return_value={'kind':'SYNTHETIC_UNIT_TEST_ONLY'}):
                output=folder/'fixture';result=native.assemble_review_payload(output,fixture=launcher)
                value=native.verify_payload(output,result)
                self.assertEqual(value['mode'],'LOCAL_SYNTHETIC_TEST_ONLY')
                self.assertEqual(value['preserved_af_manifest_sha256'],native.PRESERVED_AF_MANIFEST)
                self.assertEqual((output/'code/employee-agent/review_child_original.py').read_bytes(),(root/'code/employee-agent/review_child.py').read_bytes())
                self.assertEqual((output/'code/employee-agent/review_child.py').read_bytes(),launcher.read_bytes())
                with self.assertRaises(ValueError):source.assert_preserved_review_payload(output)

    def test_source_proof_is_pinned_and_cannot_be_relabelled(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);(root/'input-proof.json').write_text('{}')
            with patch.object(native,'PRESERVED_AF_ARTIFACT',root):
                with self.assertRaisesRegex(ValueError,'SOURCE_PROOF_CHANGED'):native.preserved_af_provenance()

    def test_m10_is_not_accepted_by_the_historical_29_file_scope(self):
        with self.assertRaisesRegex(ValueError,'UNAPPROVED_REVIEW_DEPENDENCY'):
            source.assert_review_functions_scope({'functions/'+p for p in source.AF_HCO_FILES}|{'functions/p4/review_acceptance.py'})

    def test_previous_m9_payload_cannot_be_substituted_for_current_m10(self):
        previous=Path(r'\\?\D:\AI_DEV\artifacts\ops-platform-v2\core-cloud-preflight\af-hco-p4-plan\n15-af-real-20261210\client-m9\b\release\review-payloads\3ca864626d8bdf54')
        with tempfile.TemporaryDirectory(dir='D:/AI_DEV/artifacts/ops-platform-v2') as temp:
            output=Path(temp)/'not-created'
            with patch.object(native,'PRESERVED_AF_PAYLOAD',previous),self.assertRaises(ValueError):
                native.assemble_review_payload(output)
            self.assertFalse(output.exists())

    def test_runtime_version_and_wheel_pin_are_not_caller_overrides(self):
        with tempfile.TemporaryDirectory(dir='D:/AI_DEV/artifacts/ops-platform-v2') as temp:
            root=Path(temp);self.synthetic(root)
            path=root/native.MANIFEST;original=json.loads(path.read_bytes())
            for changes in ({'playwright':'1.63.0'}, {'playwright_overlay_wheel_sha256':'0'*64}):
                value={**original,**changes};raw=json.dumps(value).encode();path.write_bytes(raw)
                with self.subTest(changes=changes),self.assertRaisesRegex(ValueError,'INVALID_REVIEW_PAYLOAD'):
                    native.verify_payload(root,sha256(raw).hexdigest())

    def test_original_m9_provenance_remains_hash_bound(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)
            (root/'input-proof.json').write_bytes((native.PRESERVED_AF_ARTIFACT/'input-proof.json').read_bytes())
            (root/'m9-source-proof.json').write_bytes(b'{}')
            with patch.object(native,'PRESERVED_AF_ARTIFACT',root),self.assertRaisesRegex(ValueError,'SOURCE_PROOF_CHANGED'):
                native.preserved_af_provenance()

if __name__=='__main__':unittest.main()

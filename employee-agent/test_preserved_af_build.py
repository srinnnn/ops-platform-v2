"""Fixed AF700 payload assembly; no compiler, installed client, merchant or registry."""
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
    def test_fixed_proof_is_complete_and_parent_keeps_original_configuration_consumer(self):
        record=native.preserved_af_provenance()
        self.assertEqual(record['source_fixed_commit'],'70066dce932fb2681bab5de6be462e587f9a2487')
        self.assertEqual((record['source_file_count'],record['code_file_count']),(52,36))
        self.assertIn('review_configuration.py',native.PARENT_FILES)
        self.assertIn('review_configuration.py',source.CLIENT_FILES)
        self.assertIn('p4/tools/anf/anf/prepared_input.py',source.AF_HCO_FILES)
        historical=json.loads((native.ROOT/'functions-source-provenance.json').read_text(encoding='utf-8'))
        self.assertTrue(historical['baseline_only'])
        self.assertEqual(len(historical['fixed_child_payload']['source_files']),31)
        self.assertEqual(historical['fixed_child_payload']['payload_sha256'],native.PRESERVED_AF_MANIFEST)
        with tempfile.TemporaryDirectory() as folder:
            proof=Path(folder)/'changed-proof.json';proof.write_bytes(b'{}')
            with patch.object(native,'PRESERVED_AF_PROOF',proof),self.assertRaisesRegex(ValueError,'PRESERVED_AF_SOURCE_PROOF_CHANGED'):
                native.preserved_af_provenance()

    def synthetic(self,root):
        names=['runtime/python.exe','code/employee-agent/review_child.py',
               *['code/functions/'+p for p in sorted(source.AF_HCO_FILES)],'code/functions/p4/review_acceptance.py']
        names.extend('vendor/fixture-%04d'%i for i in range(1159-len(names)))
        rows=[]
        for name in names:
            target=root/name;target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(name.encode())
            rows.append({'path':name,'bytes':target.stat().st_size,'sha256':sha256(target.read_bytes()).hexdigest()})
        manifest={'format_version':1,'mode':'NATIVE_REVIEW_CHILD_CANDIDATE','portal_origin':'https://rscsiyu-sit.baozun.com','playwright':'1.65.3','playwright_overlay_wheel_sha256':'679ef01e2b5af0d46338945614abb1d9243bba6c89a541ea1683140f25582cb4','functions_delivery':'AF_HCO_REVIEW_ONLY','files':rows}
        raw=json.dumps(manifest).encode();(root/native.MANIFEST).write_bytes(raw)
        return sha256(raw).hexdigest()

    def test_production_assembles_complete_original_af700_bytes_without_main_functions(self):
        with tempfile.TemporaryDirectory(prefix='ops-af700-build-test-',dir='D:/AI_DEV/artifacts/ops-platform-v2') as temp:
            output=Path(temp)/'payload'
            with patch.object(source,'_functions_closure',side_effect=AssertionError('must not rebuild old AF')):
                digest=native.assemble_review_payload(output)
            self.assertEqual(digest,'56d1bdf2299c0c7d952fa0d09806cc224e6919029eb4a1b24e157ca4a97fa2de')
            value=source.assert_preserved_review_payload(output)
            proof=json.loads(native.PRESERVED_AF_PROOF.read_bytes())
            sources={row['path']:row['packaged_sha256'] for row in proof['source_files']}
            self.assertEqual(len(value['files']),1159)
            for entry in value['files']:
                if entry['path'].startswith('code/'):
                    self.assertEqual(entry['sha256'],sources[entry['path'].removeprefix('code/')])
                self.assertEqual((output/entry['path']).read_bytes(),(native.PRESERVED_AF_PAYLOAD/entry['path']).read_bytes())
            self.assertEqual((output/native.MANIFEST).read_bytes(),(native.PRESERVED_AF_PAYLOAD/native.MANIFEST).read_bytes())
            self.assertEqual(native.preserved_af_provenance()['kind'],'VERIFIED_AF700_ARTIFACT')
            with self.assertRaises(FileExistsError):native.assemble_review_payload(output)

    def test_missing_tampered_extra_and_hardlink_inputs_are_rejected_before_copy(self):
        with tempfile.TemporaryDirectory(prefix='ops-af700-negative-',dir='D:/AI_DEV/artifacts/ops-platform-v2') as temp:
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


    def test_synthetic_launcher_derives_same_af700_base_and_cannot_pass_production_pin(self):
        with tempfile.TemporaryDirectory(prefix='ops-af700-fixture-',dir='D:/AI_DEV/artifacts/ops-platform-v2') as temp:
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

    def test_single_approval_preserves_fixed_sources_including_e559_pagination(self):
        replacements = dict(native.approval_sources())
        import private_data
        self.assertIn(private_data._ACL_SCRIPT.encode(), replacements["code/employee-agent/private_data.py"])
        self.assertEqual(set(replacements), {"code/employee-agent/private_data.py",
                                           "code/employee-agent/review_child.py",
                                           "code/functions/p4/review_employee.py",
                                           "code/functions/p4/portable_review.py",
                                           "code/functions/p4/pilot_worker.py",
                                           "code/functions/p4/tools/anf/anf/records.py",
                                           "code/functions/p4/tools/anf/anf/pioneer.py"})
        for name, digest in {
            "pilot_worker.py": "d06a4c7f315335e10879edd2ba0272c290221d9c7078a782d945f322a61f473f",
            "tools/anf/anf/records.py": "b67a70794342f93d0f4aba95dc868f64f3b9005b23cd6a93808dfc076a4a5925",
        }.items():
            self.assertEqual(sha256(replacements["code/functions/p4/" + name]).hexdigest(), digest)
        child = replacements["code/employee-agent/review_child.py"]
        self.assertIn(b"REVIEW_PROFILE_STOP_UNKNOWN", child)
        self.assertIn(b"preserve_pioneer_stop", child)
        self.assertIn(b"1.65.3", child)
        self.assertIn(b"read_approval(sys.stdin)", child)
        worker = replacements["code/functions/p4/review_employee.py"]
        self.assertIn(b"setup.enter_context(_profile_lock(brand_root))", worker)
        self.assertIn(b"SYNTHETIC_COLLECTION_PROTOCOL", worker)
        self.assertIn(b"options['approved_verifier']", worker)
        portable = replacements["code/functions/p4/portable_review.py"]
        self.assertIn(b"validate_grant(payload, scope)", portable)
        self.assertIn(b"verifier = approved_verifier", portable)
        self.assertIn(b"if not browser_open(connect)", portable)

    def test_pioneer_override_is_pinned_and_verified_in_assembled_child(self):
        name = 'code/' + native.PIONEER_PATH
        source_bytes = (native.ROOT.parent / native.PIONEER_PATH).read_bytes()
        with patch.object(native, 'PIONEER_SHA256', '0'*64), self.assertRaisesRegex(ValueError, 'INVALID_PIONEER_SOURCE'):
            dict(native.approval_sources())
        with tempfile.TemporaryDirectory(prefix='af57-', dir='D:/AI_DEV/artifacts/ops-platform-v2') as temp:
            output = Path(temp) / 'payload'
            native.assemble_review_payload(output)
            digest = native.apply_approval(output)
            self.assertEqual(sha256((output / native.MANIFEST).read_bytes()).hexdigest(), digest)
            verified = native.verify_approved_payload(output)
            self.assertEqual((output / name).read_bytes(), source_bytes)
            row = next(item for item in verified['files'] if item['path'] == name)
            self.assertEqual(row['sha256'], native.PIONEER_SHA256)
            (output / name).write_bytes((native.PRESERVED_AF_PAYLOAD / name).read_bytes())
            with self.assertRaises(ValueError):
                native.verify_approved_payload(output)

    def test_default_build_rejects_missing_pagination_patch(self):
        name = 'review_approval_patch.json'
        original = json.loads((native.ROOT / name).read_bytes())
        for path in ('pilot_worker.py', 'tools/anf/anf/records.py'):
            with self.subTest(path=path), tempfile.TemporaryDirectory() as temp:
                partial = original.copy()
                del partial['code/functions/p4/' + path]
                (Path(temp) / name).write_bytes(json.dumps(partial).encode())
                with patch.object(native, 'ROOT', Path(temp)), self.assertRaisesRegex(ValueError, 'INVALID_APPROVAL_PATCH_DIGEST'):
                    dict(native.approval_sources())

    def test_source_proof_is_pinned_and_cannot_be_relabelled(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);proof=root/'source-proof.json';proof.write_text('{}')
            with patch.object(native,'PRESERVED_AF_PROOF',proof):
                with self.assertRaisesRegex(ValueError,'SOURCE_PROOF_CHANGED'):native.preserved_af_provenance()

    def test_fixed_payload_cannot_be_mislabelled_as_source_export_scope(self):
        with self.assertRaisesRegex(ValueError,'UNAPPROVED_REVIEW_DEPENDENCY'):
            source.assert_review_functions_scope({'functions/'+p for p in source.AF_HCO_FILES}|{'functions/p4/review_acceptance.py'})

    def test_previous_m9_payload_cannot_be_substituted_for_current_af700(self):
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

    def test_current_proof_normalized_source_remains_hash_bound(self):
        with tempfile.TemporaryDirectory() as temp:
            proof=json.loads(native.PRESERVED_AF_PROOF.read_bytes())
            proof['source_files'][0]['git_normalized_sha256']='0'*64
            raw=json.dumps(proof).encode();changed=Path(temp)/'source-proof.json';changed.write_bytes(raw)
            with patch.object(native,'PRESERVED_AF_PROOF',changed),patch.object(native,'PRESERVED_AF_PROOF_SHA256',sha256(raw).hexdigest()),self.assertRaisesRegex(ValueError,'SOURCE_PROOF_CHANGED'):
                native.preserved_af_provenance()

if __name__=='__main__':unittest.main()

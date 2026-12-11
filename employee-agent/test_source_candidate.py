"""Only temporary source extraction; never registry installation or GUI startup."""
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

import build
from source_candidate import build_source_candidate, install_source_candidate, protocol_plan, verify_source_candidate, BASE, CLIENT_SOURCE, _functions_closure, AF_HCO_FILES, EXCLUDED_LEGACY_FILES, assert_review_functions_scope


class SourceCandidateTests(unittest.TestCase):
    def test_review_functions_import_closure_stays_exactly_29_without_legacy_host(self):
        closure = _functions_closure(Path(__file__).resolve().parents[1]/'functions')
        assert_review_functions_scope(closure)
        self.assertEqual(len(closure), 29)
        self.assertFalse(any('anf_employee_host' in name for name in closure))
        self.assertEqual({name.removeprefix('functions/') for name in closure}, AF_HCO_FILES)
        root = Path(__file__).resolve().parents[1]
        provenance = json.loads((root/'employee-agent/functions-source-provenance.json').read_text('utf-8'))
        self.assertTrue(provenance['baseline_only'])
        self.assertEqual(provenance['client_baseline_commit'],'bc17e740ad16900f4fb2ab9d87d833ae1be43289')
        # Current source bytes are checked by the actual exported file manifest;
        # historical overlay hashes must not falsely describe the merged worker.
        self.assertTrue(all(len(row['git_lf_sha256'])==64 for row in provenance['overlays']))


    def test_extracted_real_client_starts_owned_p4_only_http_and_releases_its_socket(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); archive = build_source_candidate(root / 'output'); installed = root / 'installed'
            install_source_candidate(archive, installed, sha256(archive.read_bytes()).hexdigest())
            source = r'''
import sys,os,socket
from pathlib import Path
from unittest.mock import patch
sys.path[:0]=[str(Path(sys.argv[1])/'employee-agent'),str(Path(sys.argv[1])/'functions')]
sys.path.extend(sys.argv[3:])
import httpx, review_child
from threading import Event
assert '/installed/' in review_child.__file__.replace('\\','/')
ports=[]
def approved_boundary(scope,portal,worker_root,origin,token,stop,**options):
    assert portal=='https://rscsiyu-sit.baozun.com'
    assert scope['task_id']=='synthetic-task'
    assert scope['application_id']=='p4-anf-hco-review'
    from urllib.parse import urlsplit
    ports.append(urlsplit(origin).port)
    with httpx.Client(base_url=origin,trust_env=False) as client:
        assert client.get('/api/review-capabilities').status_code==401
        headers={'Authorization':'Bearer '+token}
        assert client.get('/api/review-capabilities',headers=headers).status_code==200
        for route in ['/daily','/api/daily-capabilities','/static/daily.js']:
            assert client.get(route,headers=headers).status_code==404
url='ops-anf-employee://review?brand_id=e4df136a99874a164cf5910e8f8921c9&application_id=p4-anf-hco-review&task_id=synthetic-task'
with patch('p4.review_employee.start_portable_review',side_effect=approved_boundary):
    review_child.launch_review_link(url,stop=Event())
assert len(ports)==1
with socket.socket() as probe:
    assert probe.connect_ex(('127.0.0.1',ports[0]))!=0
print('EXTRACTED_NATIVE_ENTRY_P4_HTTP_VERIFIED_SYNTHETIC_AUTHORITY_ONLY')
'''
            # Reuse only already available libraries. No third-party code is
            # installed, copied into a runtime, downloaded or reported as locked.
            dependencies = [p for p in sys.path if 'site-packages' in p or 'windows-p4-test-dependencies' in p]
            env = {k:v for k,v in os.environ.items() if not k.startswith(('ANF_', 'P4_', 'OPS_'))}
            env.update(LOCALAPPDATA=str(root / 'temporary-user'), P4_ANF_LOCAL_TOOL_BEARER='synthetic-local-only')
            outcome = subprocess.run([sys.executable, '-I', '-B', '-c', source, str(installed), 'test', *dependencies],
                env=env, capture_output=True, text=True, timeout=35)
            self.assertEqual(outcome.returncode, 0, outcome.stdout + outcome.stderr)
            self.assertIn('EXTRACTED_NATIVE_ENTRY_P4_HTTP_VERIFIED_SYNTHETIC_AUTHORITY_ONLY', outcome.stdout)

    def test_source_build_extract_verify_and_protocol_plan_have_no_registration_side_effect(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive = build_source_candidate(root / 'output')
            digest = sha256(archive.read_bytes()).hexdigest()
            with patch('installer.WindowsUninstallRegistry.register') as register:
                installed = root / 'installed'
                manifest = install_source_candidate(archive, installed, digest)
                self.assertEqual(manifest['base_commit'], BASE)
                self.assertEqual(manifest['client_source_commit'], CLIENT_SOURCE)
                self.assertIsNone(manifest['final_commit'])
                self.assertFalse(manifest['runtime_included'])
                self.assertFalse(manifest['sit_verified'])
                runtime = root / 'approved python.exe'; runtime.write_bytes(b'synthetic-runtime-placeholder-not-executed')
                plan = protocol_plan(installed, runtime)
                self.assertEqual(plan['status'], 'NOT_REGISTERED')
                self.assertEqual(plan['scheme'], 'ops-p4-review')
                self.assertEqual(plan['argv'][-2:], ['--review-url', '%1'])
                self.assertTrue(plan['command'].endswith(' "%1"'))
                self.assertEqual(plan['argv'][3], str(installed / 'employee-agent/app.py'))
                register.assert_not_called()
            names = {entry['path'] for entry in manifest['files']}
            self.assertIn('functions/p4/review_employee.py', names)
            self.assertNotIn('employee-agent/mock_transport.py', names)
            self.assertFalse(any('/p1_platform/' in name for name in names))
            self.assertEqual({name.removeprefix('functions/') for name in names if name.startswith('functions/')}, AF_HCO_FILES)
            self.assertFalse({'functions/' + name for name in EXCLUDED_LEGACY_FILES} & names)
            self.assertEqual(verify_source_candidate(installed), manifest)
            with self.assertRaises(FileExistsError):
                install_source_candidate(archive, installed, digest)
            (installed / 'employee-agent/app.py').write_text('changed', encoding='utf-8')
            with self.assertRaises(ValueError):
                verify_source_candidate(installed)

    def test_wrong_digest_extra_or_unsafe_members_never_create_destination(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); archive = build_source_candidate(root / 'output'); destination = root / 'installed'
            with self.assertRaises(ValueError):
                install_source_candidate(archive, destination, 'a' * 64)
            self.assertFalse(destination.exists())
            for name in ('../escape.py', 'unexpected.py'):
                altered = root / ('altered-' + str(len(name)) + '.zip')
                with ZipFile(archive) as source, ZipFile(altered, 'w') as target:
                    for entry in source.infolist():
                        target.writestr(entry, source.read(entry))
                    target.writestr(name, b'synthetic')
                with self.assertRaises(ValueError):
                    install_source_candidate(altered, destination, sha256(altered.read_bytes()).hexdigest())
                self.assertFalse(destination.exists())

    def test_native_build_requires_original_parent_lock_before_creating_output(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / 'native'
            with patch('build.verify_locked_versions',side_effect=RuntimeError('parent lock differs')), self.assertRaisesRegex(RuntimeError, 'parent lock differs'), patch('build.subprocess.run') as process:
                build.build(output)
            self.assertFalse(output.exists()); process.assert_not_called()

    def test_new_unapproved_local_dependency_fails_packaging_instead_of_shipping_an_executor(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            current=_functions_closure(Path(__file__).resolve().parent.parent/'functions')
            for name, raw in current.items():
                destination=root/name.removeprefix('functions/');destination.parent.mkdir(parents=True,exist_ok=True);destination.write_bytes(raw)
            entry=root/'p4/review_employee.py'
            entry.write_bytes(entry.read_bytes()+b'\nimport p4.unapproved_executor\n')
            (root/'p4/unapproved_executor.py').write_text('raise RuntimeError("must never execute")\n')
            with self.assertRaisesRegex(ValueError,'UNAPPROVED_REVIEW_DEPENDENCY'):
                _functions_closure(root)
            with self.assertRaisesRegex(ValueError,'UNAPPROVED_REVIEW_DEPENDENCY'):
                assert_review_functions_scope(set(current)|{'functions/p4/bape_employee.py'})


if __name__ == '__main__':
    unittest.main()

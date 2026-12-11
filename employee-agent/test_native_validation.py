"""Acceptance-run evidence and timeout safety; no merchant, protocol or real profile."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import validate_native_candidate as validator


class NativeValidationTests(unittest.TestCase):
    def test_only_bounded_timestamps_and_finite_nonnegative_timings_are_accepted(self):
        with tempfile.TemporaryDirectory() as folder:
            profile=Path(folder);logs=profile/'OpsPlatformAgent/p4-review/launches';logs.mkdir(parents=True)
            valid={'event':'STARTING','at':'2026-12-11T02:00:00+00:00',
                   'launch_started_at':'2026-12-11T01:59:58+00:00',
                   'launch_elapsed_seconds':2.0,'payload_verification_seconds':1.5}
            bad=[{**valid,'at':'synthetic-secret'},{**valid,'launch_elapsed_seconds':-1},
                 {**valid,'payload_verification_seconds':float('nan')},{**valid,'pid':True}]
            (logs/'test.jsonl').write_text('\n'.join(json.dumps(row) for row in [valid,*bad]))
            rows,rejected=validator._journal_snapshot(profile)
            self.assertEqual(rows,[valid]);self.assertEqual(rejected,4)

    def fixture(self, folder, functions=30):
        output=Path(folder);payload=output/'release/review-payloads'/('a'*16)
        payload.mkdir(parents=True)
        (output/'build-manifest.json').write_text(json.dumps({'mode':'NATIVE_REVIEW_DUAL_RUNTIME_CANDIDATE',
            'client_sha256':'b'*64,'payload_sha256':'a'*64,'installer_sha256':'c'*64,'version':'0.3.0'}))
        (payload/'package-manifest.json').write_text(json.dumps({'functions_delivery':'AF_HCO_REVIEW_ONLY','files':[{'path':'code/functions/p4/fixture_'+str(i)+'.py'} for i in range(functions)]+[{'path':'runtime/python.exe'},{'path':'code/employee-agent/review_child.py'}]}))
        return output

    def simulated_install(self, source, destination):
        if destination.exists():return '已安装'
        child=destination/'review-payloads'/('a'*16)/'code/employee-agent/review_child.py'
        child.parent.mkdir(parents=True);child.write_text('synthetic never executed')
        return '安装完成'

    def cleanup_retained(self, receipt):
        root=Path(receipt['temporary_directory'])
        self.assertEqual(root.parent.resolve(),Path(tempfile.gettempdir()).resolve())
        self.assertTrue(root.name.startswith('ops-native-pair-'));self.assertFalse(root.is_symlink())
        shutil.rmtree(root)

    def process_factory(self, *, timeout_at=None):
        created=[]
        def factory(argv, **options):
            index=len(created)+1
            process=Mock(pid=100+index,returncode=1)
            process.poll.return_value=1;process.wait.return_value=1
            if index==timeout_at:
                process.returncode=None;process.poll.return_value=None
                process.wait.side_effect=subprocess.TimeoutExpired(['synthetic-owned-placeholder'],45)
            if index==6:
                logs=Path(options['env']['LOCALAPPDATA'])/'OpsPlatformAgent/p4-review/launches'
                logs.mkdir(parents=True)
                records=[{'event':'STARTING'},{'event':'STARTED','pid':200}]
                if index!=timeout_at:
                    records.extend([{'event':'CHILD_READY'},{'event':'CHILD_REJECTED'},{'event':'EXITED','pid':200,'code':1}])
                (logs/'synthetic.jsonl').write_text(''.join(json.dumps(row)+'\n' for row in records))
            created.append(process);return process
        return factory,created

    def test_timeout_writes_failed_receipt_preserves_prior_cases_workspace_and_safe_child_evidence(self):
        with tempfile.TemporaryDirectory() as folder:
            output=self.fixture(folder,functions=2);factory,created=self.process_factory(timeout_at=6)
            with patch.object(validator,'digest',return_value='b'*64),patch.object(validator,'assert_preserved_review_payload',side_effect=lambda path:json.loads((path/'package-manifest.json').read_text())), \
                    patch.object(validator,'install',side_effect=self.simulated_install),patch.object(validator.subprocess,'Popen',side_effect=factory):
                with self.assertRaises(subprocess.TimeoutExpired):validator.validate(output)
            receipt=json.loads((output/'native-lifecycle-evidence.json').read_text())
            try:
                self.assertEqual(receipt['status'],'FAILED_LOCAL_ONLY');self.assertEqual(receipt['failure'],'TIMEOUT')
                self.assertEqual(receipt['functions_file_count'],2)
                self.assertEqual(receipt['phase'],'EXPECTED_CHILD');self.assertEqual(len(receipt['outcomes']),5)
                self.assertTrue(receipt['workspace_retained'])
                self.assertEqual(receipt['observed_processes'][-1],{'pid':106,'exit':None,'stop':'UNKNOWN'})
                self.assertEqual([row['event'] for row in receipt['child_journal']],['STARTING','STARTED'])
                self.assertNotIn(validator.URL,json.dumps(receipt))
                for process in created:
                    process.kill.assert_not_called();process.terminate.assert_not_called()
                self.assertEqual(created[-1].wait.call_args.kwargs['timeout'],45)
            finally:self.cleanup_retained(receipt)

    def test_success_still_requires_original_child_proof_and_cleans_only_confirmed_owned_workspace(self):
        with tempfile.TemporaryDirectory() as folder:
            output=self.fixture(folder);factory,created=self.process_factory()
            with patch.object(validator,'digest',return_value='b'*64),patch.object(validator,'assert_preserved_review_payload',side_effect=lambda path:json.loads((path/'package-manifest.json').read_text())), \
                    patch.object(validator,'install',side_effect=self.simulated_install),patch.object(validator.subprocess,'Popen',side_effect=factory):
                result=validator.validate(output)
            self.assertEqual(result['functions_file_count'],30)
            self.assertEqual(result['status'],'PASSED_LOCAL_ONLY');self.assertEqual(result['phase'],'COMPLETE')
            self.assertFalse(result['workspace_retained']);self.assertFalse(Path(result['temporary_directory']).exists())
            self.assertEqual([row['event'] for row in result['child_journal']],['STARTING','STARTED','CHILD_READY','CHILD_REJECTED','EXITED'])
            self.assertEqual(len(created),7)
            self.assertEqual([p.wait.call_args.kwargs['timeout'] for p in created],[30,30,30,30,30,45,30])

    def test_af700_outer_label_cannot_bypass_real_payload_before_install(self):
        with tempfile.TemporaryDirectory() as folder:
            output=self.fixture(folder)
            record=json.loads((output/'build-manifest.json').read_text())
            record['af_payload_source']={'kind':'VERIFIED_AF700_ARTIFACT','payload_sha256':validator.PRESERVED_AF_MANIFEST}
            (output/'build-manifest.json').write_text(json.dumps(record))
            with patch.object(validator,'digest',return_value='b'*64),patch.object(validator,'install') as install,patch.object(validator.subprocess,'Popen') as spawn:
                with self.assertRaises(ValueError):validator.validate(output)
                install.assert_not_called();spawn.assert_not_called()
            receipt=json.loads((output/'native-lifecycle-evidence.json').read_text())
            self.assertIsNone(receipt['functions_file_count'])

    def test_existing_attempt_is_never_overwritten_and_separate_receipt_is_required(self):
        with tempfile.TemporaryDirectory() as folder:
            output=self.fixture(folder);receipt=output/'native-lifecycle-evidence.json';raw='{"status":"RUNNING_LOCAL_ONLY","old":true}'
            receipt.write_text(raw)
            with self.assertRaises(FileExistsError),patch.object(validator.subprocess,'Popen') as spawn:
                validator.validate(output)
            spawn.assert_not_called();self.assertEqual(receipt.read_text(),raw)

    def test_initial_validation_error_is_terminal_failed_and_does_not_start_a_process(self):
        with tempfile.TemporaryDirectory() as folder:
            output=self.fixture(folder);separate=output/'separate-attempt.json'
            with patch.object(validator,'digest',return_value='wrong'),patch.object(validator.subprocess,'Popen') as spawn:
                with self.assertRaises(AssertionError):validator.validate(output,evidence_path=separate)
            result=json.loads(separate.read_text());self.assertEqual(result['status'],'FAILED_LOCAL_ONLY')
            self.assertEqual(result['phase'],'INITIALIZING');self.assertIsNone(result['temporary_directory']);spawn.assert_not_called()

    def test_real_owned_process_timeout_does_not_kill_it_and_waits_for_its_natural_exit(self):
        processes=[]
        allow={'SYSTEMROOT','WINDIR','PATH','TEMP','TMP'}
        env={key:value for key,value in os.environ.items() if key.upper() in allow}
        try:
            with self.assertRaises(subprocess.TimeoutExpired):
                validator._run_owned_process([sys.executable,'-B','-c','import time;time.sleep(.6)'],env,.02,processes.append)
            self.assertEqual(len(processes),1);self.assertIsNone(processes[0].poll())
        finally:
            for process in processes:self.assertEqual(process.wait(timeout=5),0)

    def test_unexpected_or_sensitive_journal_content_is_not_copied_into_receipt(self):
        with tempfile.TemporaryDirectory() as folder:
            profile=Path(folder);logs=profile/'OpsPlatformAgent/p4-review/launches';logs.mkdir(parents=True)
            (logs/'test.jsonl').write_text('{"event":"CHILD_READY","password":"synthetic-secret"}\nnot-json\n{"event":"CHILD_REJECTED"}\n')
            records,rejected=validator._journal_snapshot(profile)
            self.assertEqual(records,[{'event':'CHILD_REJECTED'}]);self.assertEqual(rejected,2)
            self.assertNotIn('synthetic-secret',json.dumps(records))


if __name__=='__main__':unittest.main()

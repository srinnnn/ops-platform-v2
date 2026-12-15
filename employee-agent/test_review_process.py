"""Native process policy; real EXE lifecycle additionally exercised by artifact validation."""
import io
import json
from pathlib import Path
import tempfile
from time import monotonic, sleep
import unittest
from unittest.mock import Mock, patch

from review_adapter import launch_review_link
from review_link import validate_native_review_link

URL = 'ops-anf-employee://review?brand_id=e4df136a99874a164cf5910e8f8921c9&application_id=p4-anf-hco-review&task_id=synthetic-task'


class ReviewProcessTests(unittest.TestCase):
    def test_ready_timing_is_saved_before_child_exit_without_url_or_secret(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); data = root / 'private'; data.mkdir()
            child = Mock(pid=1234, returncode=0)
            child.stdout = io.StringIO('{"event":"CHILD_READY"}\n{"event":"CHILD_FINISHED"}\n')
            child.stdin = io.StringIO()
            def poll():
                until = monotonic() + 2
                while monotonic() < until:
                    journals = list((data / 'launches').glob('*.jsonl'))
                    if journals:
                        rows = [json.loads(line) for line in journals[0].read_text().splitlines()]
                        if any(row['event'] == 'CHILD_READY' for row in rows):
                            self.assertNotIn('EXITED', [row['event'] for row in rows])
                            return 0
                    sleep(.01)
                self.fail('子进程尚未退出时必须保存就绪时点')
            child.poll.side_effect = poll
            with patch('review_adapter.verify_payload'), patch('private_data.ensure_private_data_dir', return_value=data):
                launch_review_link(URL, installation=root, expected_manifest='a' * 64,
                    environ={'LOCALAPPDATA': str(root)}, process_factory=Mock(return_value=child))
            rows = [json.loads(line) for line in next((data / 'launches').glob('*.jsonl')).read_text().splitlines()]
            self.assertGreaterEqual(rows[0]['payload_verification_seconds'], 0)
            self.assertIn('launch_started_at', rows[0])
            elapsed = [row['launch_elapsed_seconds'] for row in rows]
            self.assertEqual(elapsed, sorted(elapsed))
            self.assertTrue(all('at' in row for row in rows))

    def test_native_parent_never_imports_p4_and_launches_fixed_isolated_child_without_argv_secret(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); data = root / 'private'; data.mkdir()
            child = Mock(pid=1234,returncode=0); child.poll.return_value=0
            child.stdout=io.StringIO('{"event":"CHILD_READY"}\n{"event":"CHILD_FINISHED"}\n')
            child.stdin=io.StringIO(); factory=Mock(return_value=child)
            with patch('review_adapter.verify_payload'),patch('private_data.ensure_private_data_dir',return_value=data):
                self.assertEqual(launch_review_link(URL,installation=root,expected_manifest='a'*64,environ={
                    'LOCALAPPDATA':str(root),'P4_ANF_LOCAL_TOOL_BEARER':'synthetic-secret','P4_DEVICE_BEARER':'must-not-inherit',
                    'PYTHONPATH':'untrusted','HTTP_PROXY':'untrusted','PLAYWRIGHT_NODEJS_PATH':'untrusted'},process_factory=factory),0)
            argv=factory.call_args.args[0]; options=factory.call_args.kwargs
            self.assertEqual(argv[1:4],['-I','-S','-B']);self.assertTrue(argv[0].endswith('runtime\\python.exe'))
            self.assertNotIn('synthetic-secret',str(argv));self.assertEqual(options['env']['P4_ANF_LOCAL_TOOL_BEARER'],'synthetic-secret')
            self.assertFalse({'P4_DEVICE_BEARER','PYTHONPATH','HTTP_PROXY','PLAYWRIGHT_NODEJS_PATH'}&options['env'].keys())
            text=next((data/'launches').glob('*.jsonl')).read_text()
            self.assertNotIn(URL,text);self.assertNotIn('synthetic-secret',text)
            self.assertEqual([json.loads(line)['event'] for line in text.splitlines()],['STARTING','STARTED','CHILD_READY','CHILD_FINISHED','EXITED'])

    def test_missing_or_wrong_scope_has_no_private_directory_or_subprocess(self):
        for value in ['',URL+'&task_id=other',URL.replace('synthetic-task',''),URL.replace('p4-anf-hco-review','p1-daily'),URL+'#']:
            with self.subTest(value=value),patch('review_adapter.verify_payload') as verify,patch('private_data.ensure_private_data_dir') as ensure:
                factory=Mock()
                with self.assertRaises(ValueError):launch_review_link(value,process_factory=factory)
                factory.assert_not_called();ensure.assert_not_called();verify.assert_not_called()

    def test_actual_child_failure_or_missing_finished_proof_cannot_be_parent_success(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);data=root/'data';data.mkdir()
            child=Mock(pid=9,returncode=1);child.poll.return_value=1
            child.stdout=io.StringIO('{"event":"CHILD_READY"}\n{"event":"CHILD_REJECTED"}\n');child.stdin=io.StringIO()
            with patch('review_adapter.verify_payload'),patch('private_data.ensure_private_data_dir',return_value=data):
                with self.assertRaisesRegex(ValueError,'LOCAL_REVIEW_CHILD_REJECTED'):
                    launch_review_link(URL,installation=root,expected_manifest='b'*64,environ={'LOCALAPPDATA':str(root)},process_factory=Mock(return_value=child))

    def test_missing_terminal_event_or_broken_stream_is_unknown(self):
        for raw in ('', '{"event":"CHILD_READY"}\n', 'broken\n{"event":"CHILD_READY"}\n{"event":"CHILD_REJECTED"}\n', None):
            with self.subTest(raw=raw), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                child = Mock(pid=13, returncode=1)
                child.poll.return_value = 1
                child.stdin = io.StringIO()
                if raw is None:
                    child.stdout.readline.side_effect=OSError("synthetic")
                else:
                    child.stdout=io.StringIO(raw)
                with patch('review_adapter.verify_payload'), patch('private_data.ensure_private_data_dir',return_value=root):
                    with self.assertRaisesRegex(ValueError,'LOCAL_REVIEW_STOP_UNKNOWN'):
                        launch_review_link(URL, installation=root, expected_manifest='b'*64,
                                           environ={'LOCALAPPDATA':str(root)}, process_factory=Mock(return_value=child))

    def test_fast_child_exit_does_not_clear_unknown_stop(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            child = Mock(pid=13, returncode=1)
            child.poll.return_value = 1
            child.stdin = io.StringIO()
            child.stdout = io.StringIO('{"event":"CHILD_READY"}\n{"event":"CHILD_STOP_UNKNOWN"}\n')
            with patch('review_adapter.verify_payload'), patch('private_data.ensure_private_data_dir',return_value=root):
                with self.assertRaisesRegex(ValueError,'LOCAL_REVIEW_STOP_UNKNOWN'):
                    launch_review_link(URL, installation=root, expected_manifest='b'*64,
                                       environ={'LOCALAPPDATA':str(root)}, process_factory=Mock(return_value=child))

    def test_child_unknown_with_failed_quarantine_does_not_get_killed_or_record_false_exit(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);data=root/'data';data.mkdir()
            child=Mock(pid=9,returncode=None);child.poll.return_value=None
            child.stdout=io.StringIO('{"event":"CHILD_READY"}\n{"event":"CHILD_STOP_UNKNOWN"}\n');child.stdin=io.StringIO()
            with patch('review_adapter.verify_payload'),patch('private_data.ensure_private_data_dir',return_value=data), \
                    patch('review_adapter.monotonic',side_effect=[0,4]):
                with self.assertRaisesRegex(ValueError,'LOCAL_REVIEW_STOP_UNKNOWN'):
                    launch_review_link(URL,installation=root,expected_manifest='b'*64,environ={'LOCALAPPDATA':str(root)},process_factory=Mock(return_value=child))
            child.kill.assert_not_called();child.terminate.assert_not_called()
            records=[json.loads(line) for line in next((data/'launches').glob('*.jsonl')).read_text().splitlines()]
            self.assertNotIn('EXITED',[row['event'] for row in records])
            self.assertEqual({key: records[-1][key] for key in ('event', 'pid')}, {'event':'STOP_UNKNOWN','pid':9})


if __name__=='__main__':unittest.main()

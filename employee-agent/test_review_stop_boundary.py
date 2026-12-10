"""Real child/process and loopback shutdown; merchant and Core are synthetic."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from time import monotonic, sleep
import unittest

AF = 'e4df136a99874a164cf5910e8f8921c9'
URL = 'ops-anf-employee://review?brand_id=' + AF + '&application_id=p4-anf-hco-review&task_id=synthetic-task'

SCRIPT = r'''
import io, json, os, subprocess, sys, time
from pathlib import Path
from types import SimpleNamespace
from threading import Event
from unittest.mock import patch
source, local, fail = sys.argv[1:]
sys.path[:0] = [source + '/employee-agent', source + '/functions']
sys.path.append('D:/AI_DEV/artifacts/anf/releases/v9/build-7i9ptgkn/ANF-Review-0.2.0-v9-windows-x64/payload/runtime/Lib/site-packages')
sys.path.append('D:/AI_DEV/artifacts/ops-platform-v2/windows-p4-test-dependencies')
import httpx, review_child
from p4.review_employee import run_review_employee
local = Path(local); root = local / 'OpsPlatformAgent/p4-review'
os.environ['LOCALAPPDATA'] = str(local)
url = 'ops-anf-employee://review?brand_id=e4df136a99874a164cf5910e8f8921c9&application_id=p4-anf-hco-review&task_id=synthetic-task'
class HangingBrowser:
    def __init__(self, *args, **kwargs):
        self.stopping = Event()
        self.child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(90)'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        (local/'browser-pid').write_text(str(self.child.pid))
    def close(self):
        (local/'close-entered').write_text('yes')
        until = time.monotonic() + 30
        while not (local/'release-close').exists() and time.monotonic() < until:
            time.sleep(.02)
        self.child.terminate(); self.child.wait(5)
        (local/'close-finished').write_text('yes')
def launch(value, **kwargs):
    return run_review_employee(value, portal_origin='https://fixture.invalid', root=root, local_token='synthetic-local',
        stop=Event(), browser_factory=HangingBrowser, browser_open=lambda _:True,
        transport=httpx.MockTransport(lambda _:httpx.Response(403)), shutdown_timeout=.5)
original = Path.open
def opened(path, *args, **kwargs):
    if fail == 'yes' and path.name == '.review-stop-unknown':
        raise PermissionError('synthetic marker disk failure')
    return original(path, *args, **kwargs)
review_child.sys = SimpleNamespace(version_info=(3,12,10),flags=SimpleNamespace(isolated=True,no_site=True),dont_write_bytecode=True,stdin=io.StringIO(''))
with patch('sys.argv',['review_child.py','--review-url',url]), patch('importlib.metadata.version',return_value='1.63.0'), patch.object(review_child,'launch_review_link',side_effect=launch), patch.object(Path,'open',opened):
    raise SystemExit(review_child.main())
'''


class StopBoundaryTests(unittest.TestCase):
    def scenario(self, fail):
        from p4.review_employee import _profile_lock
        with tempfile.TemporaryDirectory(prefix='ops-stop-boundary-') as directory:
            local = Path(directory)
            process = subprocess.Popen([sys.executable, '-B', '-X', 'utf8', '-c', SCRIPT, str(Path(__file__).resolve().parent.parent), directory, 'yes' if fail else 'no'],
                                       stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')
            try:
                deadline = monotonic() + 15
                while not (local/'close-entered').exists() and process.poll() is None and monotonic() < deadline:
                    sleep(.02)
                if not (local/'close-entered').exists():
                    stdout, stderr = process.communicate(timeout=5)
                    self.fail('real service shutdown did not start: ' + stdout + stderr)
                profile = local/'OpsPlatformAgent/p4-review'/AF
                marker = profile/'.review-stop-unknown'
                if fail:
                    sleep(.6)
                    self.assertIsNone(process.poll(), 'disk failure must keep child/actual lock alive')
                    self.assertFalse(marker.exists())
                    with self.assertRaisesRegex(ValueError, 'REVIEW_PROFILE_ALREADY_RUNNING'):
                        with _profile_lock(profile): pass
                    (local/'release-close').write_text('release synthetic browser')
                    stdout, stderr = process.communicate(timeout=10)
                    self.assertTrue((local/'close-finished').exists())
                    with _profile_lock(profile): pass
                else:
                    deadline = monotonic() + 5
                    while not marker.exists() and monotonic() < deadline:
                        sleep(.02)
                    self.assertEqual(marker.read_text(), 'LOCAL_REVIEW_STOP_UNKNOWN\n')
                    self.assertFalse((local/'close-finished').exists(), 'quarantine must precede slow browser close')
                    (local/'release-close').write_text('release synthetic browser after quarantine')
                    stdout, stderr = process.communicate(timeout=10)
                    with self.assertRaisesRegex(ValueError, 'REVIEW_PROFILE_STOP_UNKNOWN'):
                        with _profile_lock(profile): pass
                self.assertEqual(process.returncode, 1, stderr)
                events = [json.loads(line)['event'] for line in stdout.splitlines() if line.startswith('{')]
                self.assertEqual(events, ['CHILD_READY', 'CHILD_STOP_UNKNOWN'])
                self.assertNotIn(URL, stdout)
                self.assertNotIn('synthetic-local', stdout)
            finally:
                (local/'release-close').write_text('cleanup synthetic browser')
                if process.poll() is None:
                    process.wait(timeout=35)
                # This PID was created solely by this test and recorded before
                # UNKNOWN. Clean it without touching unrelated browser tasks.
                if (local/'browser-pid').exists():
                    import ctypes
                    kernel = ctypes.windll.kernel32
                    handle = kernel.OpenProcess(0x0001 | 0x00100000, False, int((local/'browser-pid').read_text()))
                    if handle:
                        kernel.TerminateProcess(handle, 0); kernel.WaitForSingleObject(handle, 5000); kernel.CloseHandle(handle)

    def test_unknown_stop_is_persistent_before_child_exit(self):
        self.scenario(False)

    def test_quarantine_disk_failure_retains_actual_process_lock_until_browser_close(self):
        self.scenario(True)


if __name__ == '__main__': unittest.main()

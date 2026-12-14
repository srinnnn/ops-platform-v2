"""Synthetic review progress, routing and native window lifecycle."""
import io
import os
from pathlib import Path
import sys
import tempfile
import threading
import tkinter as tk
import unittest
from unittest.mock import Mock, patch

import app
import review_adapter
import review_window

URL = ('ops-p4-review://start?brand_id=e4df136a99874a164cf5910e8f8921c9'
       '&application_id=p4-anf-hco-review&task_id=synthetic-task')


class ReviewWindowTests(unittest.TestCase):
    def test_installed_protocol_shows_window_and_validation_can_run_headless(self):
        for url in (URL, URL.replace('ops-p4-review://start', 'ops-anf-employee://review')):
            for args in ([url], ['--review-url', url]):
                with patch.object(sys, 'frozen', True, create=True), patch.object(sys, 'argv', ['agent.exe', *args]), \
                        patch('review_window.run_review_window', return_value=0) as show, \
                        patch('review_adapter.launch_review_link', return_value=0) as hidden, patch.dict(os.environ):
                    os.environ.pop('OPS_REVIEW_SYNTHETIC_HEADLESS', None)
                    self.assertEqual(app.main(), 0)
                    show.assert_called_once_with(url)
                    hidden.assert_not_called()
                    os.environ['OPS_REVIEW_SYNTHETIC_HEADLESS'] = '1'
                    self.assertEqual(app.main(), 0)
                    hidden.assert_called_once_with(url)

    def test_only_validated_adapter_completion_finishes(self):
        for events, expected in [
            ('', ['started', 'failed']),
            ('{"event":"CHILD_READY"}\n{"event":"CHILD_STOP_UNKNOWN"}\n', ['started', 'ready', 'unknown']),
            ('synthetic-private-value\n{"event":"CHILD_READY"}\n{"event":"CHILD_FINISHED"}\n',
             ['started', 'ready', 'finishing', 'finished']),
        ]:
            with tempfile.TemporaryDirectory() as folder:
                child = Mock(pid=1234, returncode=0, stdout=io.StringIO(events), stdin=io.StringIO())
                child.poll.return_value = 0
                original = review_adapter.launch_review_link
                def launch(url, **kwargs):
                    return original(url, installation=folder, expected_manifest='a'*64,
                                    environ={'LOCALAPPDATA': folder}, **kwargs)
                updates = []
                with patch('review_adapter.launch_review_link', side_effect=launch), \
                        patch('review_adapter.verify_payload'), \
                        patch('private_data.ensure_private_data_dir', return_value=Path(folder)), \
                        patch('review_window.subprocess.Popen', return_value=child):
                    review_window.execute(URL, updates.append)
                self.assertEqual(updates, expected)

    def test_errors_are_sanitized(self):
        for reason, state in [('LOCAL_REVIEW_STOP_UNKNOWN', 'unknown'),
                              ('P4_LOCAL_TOOL_CONFIGURATION_REQUIRED', 'configuration'),
                              ('synthetic-private-value', 'failed')]:
            updates = []
            with patch('review_adapter.launch_review_link', side_effect=ValueError(reason)):
                review_window.execute(URL, updates.append)
            self.assertEqual(updates, [state])

    def test_native_close_minimizes_until_worker_finishes(self):
        root = tk.Tk()
        finished = threading.Event()
        observed = []
        def run(url, publish):
            observed.append(threading.current_thread() is not threading.main_thread())
            publish('ready')
            if finished.wait(4):
                publish('finished')
        def close():
            root.tk.call(root.protocol('WM_DELETE_WINDOW'))
        def check():
            if '运行中' in root.title() and not finished.is_set():
                close()
                observed.append(root.state())
                finished.set()
            elif '已结束' in root.title():
                observed.append(root.title())
                close()
                return
            root.after(50, check)
        root.after(200, check)
        root.after(5000, root.destroy)
        with patch('tkinter.Tk', return_value=root), patch('review_window.execute', side_effect=run):
            self.assertEqual(review_window.run_review_window(URL), 0)
        self.assertEqual(observed, [True, 'iconic', 'AF 活动复查 · 本机运行已结束'])


if __name__ == '__main__':
    unittest.main()

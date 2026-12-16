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
    def test_compact_body_stays_in_bounds_and_settings_do_not_reset_a_task(self):
        import gc
        import sit_window as ui
        root = tk.Tk()
        try:
            state = tk.StringVar(root, "请连接上海 SIT，在浏览器中用公司账号确认这台电脑。")
            view = ui.CompactWindow(root, state, Mock())
            buttons = ui.NativeButtons(view.options, [(name, Mock()) for name in
                                       ("连接上海 SIT", "打开工作站", "重新绑定")],
                                       daylight=True, horizontal=True, button_width=136)
            background = ui._background_controls(view.options, view.setting_note, Mock())
            panel = review_window.TaskPanel(view.body, root, Mock(), view.task_changed)
            view.attach(buttons, background, panel)
            root.update()
            self.assertEqual((root.winfo_width(), root.winfo_height()), (540, 420))
            self.assertTrue(view.options.winfo_ismapped())
            view.connected(True, "员工标识 ···1234")
            view.receiving(ui._WAITING_FOR_REVIEW, False)
            root.update()
            self.assertTrue(view.idle.winfo_ismapped())
            scope = dict(brand_id="44fb5b8cf9f4700a8ca57bd06605377e", task_id="a"*32)
            for size in ("540x420", "480x400"):
                root.geometry(size)
                for stage in review_window.STATES:
                    panel.display(scope, stage)
                    root.update()
                    self.assertTrue(panel.row.winfo_ismapped())
                    self.assertLessEqual(panel.row.winfo_reqheight(), view.body.winfo_height(), stage)
                    self.assertLessEqual(panel.links.frame.winfo_reqwidth(), view.body.winfo_width())
            panel.display(scope, "automatic")
            start = panel.started_at
            view.toggle_settings()
            root.update()
            self.assertFalse(panel.row.winfo_ismapped())
            panel.display(scope, "retry1")
            with patch.object(review_window.time, "monotonic", return_value=start + 64):
                panel.update_elapsed()
            self.assertEqual(panel.elapsed.get(), "已用 01:04")
            view.toggle_settings()
            root.update()
            self.assertTrue(panel.row.winfo_ismapped())
            panel.display(scope, "finished")
            panel.dismiss()
            root.update()
            self.assertTrue(view.idle.winfo_ismapped())
            view.connected(False)
            panel.clear_binding()
            self.assertNotIn("1234", view.identity.get())
            self.assertIsNone(panel.scope)
            self.assertEqual(panel.task.get(), "")
            self.assertEqual(panel.heading.get(), "")
        finally:
            root.destroy()
            self.addCleanup(gc.collect)

    def test_launch_retries_share_budget_and_preserve_one_child(self):
        busy = OSError()
        busy.winerror = 32
        for succeed in (True, False):
            with self.subTest(succeed=succeed), tempfile.TemporaryDirectory() as folder:
                stop = threading.Event()
                stages = []
                attempts = review_adapter.StartAttempts(stop, stages.append)
                child = Mock(pid=1234, returncode=0, stdin=io.StringIO(),
                             stdout=io.StringIO('{"event":"CHILD_READY"}\n{"event":"CHILD_FINISHED"}\n'))
                child.poll.return_value = 0
                with patch.object(stop, 'wait', return_value=False) as wait, \
                        patch('review_adapter.verify_payload', side_effect=[busy, None]), \
                        patch('private_data.ensure_private_data_dir', return_value=Path(folder)), \
                        patch('review_adapter.subprocess.Popen', side_effect=[busy, busy, child if succeed else busy]) as spawn:
                    def launch():
                        return review_adapter.launch_review_link(URL, installation=folder, expected_manifest='a'*64,
                            environ={'LOCALAPPDATA': folder}, attempts=attempts, stop=stop)
                    if succeed:
                        self.assertEqual(launch(), 0)
                    else:
                        with self.assertRaisesRegex(review_adapter.StartFailure, 'locked'):
                            launch()
                    self.assertEqual(spawn.call_count, 3)
                    self.assertEqual(stages, ['retry1', 'retry2', 'retry3'])
                    self.assertEqual([call.args[0] for call in wait.call_args_list], [1, 2, 4])

    def test_all_approved_brands_show_start_retries_and_reason(self):
        from review_link import BRANDS, COLLECTOR_BRANDS
        panel = review_window.TaskPanel.__new__(review_window.TaskPanel)
        panel.visible = True
        panel.elapsed = Mock()
        panel.started_at = panel.scope = None
        panel.on_change = Mock()
        for name in ("row", "links", "heading", "detail", "task"):
            setattr(panel, name, Mock())
        for brand in BRANDS.union(COLLECTOR_BRANDS.values()):
            for stage in ("automatic", "retry1", "retry2", "retry3", "locked", "resources"):
                panel.display({"brand_id":brand, "task_id":"synthetic"}, stage)
                label = panel.heading.set.call_args.args[0]
                self.assertFalse(label.startswith("员工机"))
                if brand == COLLECTOR_BRANDS["rituals-price-audit"]:
                    self.assertTrue(label.startswith("Rituals"))
                self.assertIn(review_window.STATES[stage][0], label)

    def test_stop_and_permanent_error_never_retry(self):
        for code, expected in [(5, 'denied'), (2, 'missing'), (1450, 'cancelled')]:
            error = OSError()
            error.winerror = code
            operation = Mock(side_effect=error)
            stop = threading.Event()
            with patch.object(stop, 'wait', return_value=True), self.assertRaisesRegex(review_adapter.StartFailure, expected):
                review_adapter.StartAttempts(stop, None).attempt(operation)
            operation.assert_called_once()

    def test_dismiss_is_display_only_and_cannot_hide_running_or_uncertain_stop(self):
        panel = review_window.TaskPanel.__new__(review_window.TaskPanel)
        panel.visible = True
        panel.elapsed = Mock()
        panel.started_at = panel.scope = None
        panel.on_change = Mock()
        for name in ("root", "row", "buttons", "background", "links", "heading", "detail", "task"):
            setattr(panel, name, Mock())
        panel.root.winfo_width.return_value = 600
        scope = dict(brand_id="e4df136a99874a164cf5910e8f8921c9", task_id="synthetic-task")
        for stage in ("checking", "automatic", "unknown"):
            panel.display(scope, stage)
            panel.dismiss()
            self.assertTrue(panel.visible)
        panel.display(scope, "failed")
        panel.heading.set.assert_called_with("AF 复查 · 本次启动未完成")
        panel.dismiss()
        self.assertFalse(panel.visible)
        panel.on_change.reset_mock()
        self.assertIs(panel.scope, scope)
        panel.display(scope, "duplicate")
        panel.on_change.assert_called_once()
        self.assertTrue(panel.visible)
        self.assertIn("未重复启动", panel.detail.set.call_args.args[0])

    def test_missing_configuration_can_resume_with_new_authorization(self):
        for stage in ('configuration',):
            hint = review_window.STATES[stage][1]
            self.assertIn('本次未启动', hint)
            self.assertIn('可能自动开始', hint)
            self.assertIn('请勿重复提交', hint)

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
            # An exit without the child's stop receipt cannot confirm termination.
            ('', ['started', 'unknown']),
            ('{"event":"CHILD_READY"}\n{"event":"CHILD_STOP_UNKNOWN"}\n', ['started', 'ready', 'unknown']),
            ('synthetic-private-value\n{"event":"CHILD_READY"}\n{"event":"CHILD_FINISHED"}\n',
             ['started', 'ready', 'finishing', 'unknown']),
            ('{"event":"CHILD_READY"}\n{"event":"CHILD_FINISHED"}\n',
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

    def test_packets_are_canonical_and_cannot_carry_urls_or_proofs(self):
        for url in (URL, URL.replace('ops-p4-review://start','ops-anf-employee://review')):
            wire = review_window._packet(url)
            self.assertNotIn(b'://',wire)
            self.assertEqual(review_window._decode(wire),url)
            for invalid in (wire+b'&proof=x',wire+b':extra',wire+b'\n',b'https://x',b'0:unknown:t'):
                with self.assertRaises(ValueError):
                    review_window._decode(invalid)

    def test_unconfirmed_exit_blocks_another_launch(self):
        import sit_window
        review = sit_window.BackgroundReview(Mock(), threading.Event())
        with patch('review_adapter.reserve_dispatch'), patch('review_window.execute') as launch:
            review.start_manual(URL)
            review.thread.join(2)
            self.assertTrue(review._uncertain)
            review.start_manual(URL+'2')
            launch.assert_called_once()
            self.assertEqual([review.progress.get_nowait()[1] for _ in range(3)],['checking','unknown','blocked'])

    def test_journal_failure_after_spawn_freezes_pickup_and_reset(self):
        import sit_window
        review = sit_window.BackgroundReview(Mock(current=lambda:'current'), threading.Event())
        connection = Mock(current_binding=lambda:'current')
        def fail(url, process_factory, **kwargs):
            process_factory()
            raise OSError('synthetic disk error')
        with patch('review_adapter.reserve_dispatch'), patch('review_adapter.launch_review_link',side_effect=fail), \
                patch('review_window.subprocess.Popen',return_value=Mock(stdout=io.StringIO())):
            review.start_manual(URL)
            review.thread.join(2)
            self.assertTrue(review._uncertain)
            self.assertIn('待确认',review.update(connection,'tick'))
            connection.take_review.assert_not_called()
            with self.assertRaises(RuntimeError):
                review.reset_binding(connection)
            connection.reset.assert_not_called()

    def test_employee_change_discards_old_feedback_only_after_reset_succeeds(self):
        import sit_window
        review = sit_window.BackgroundReview(Mock(current=lambda: None), threading.Event())
        connection = Mock()
        review.result = sit_window._REJECTED_WAITING
        review.poll_failures = 3
        review._shown.add(("brand", "task"))
        connection.reset.side_effect = RuntimeError("unconfirmed")
        with self.assertRaises(RuntimeError):
            review.reset_binding(connection)
        self.assertEqual(review.result, sit_window._REJECTED_WAITING)
        self.assertEqual(review.poll_failures, 3)
        connection.reset.side_effect = None
        review.reset_binding(connection)
        self.assertEqual(review.poll_failures, 0)
        self.assertIn(("brand", "task"), review._shown)
        connection.take_review.return_value = None
        with patch('review_adapter.reserve_dispatch'):
            self.assertEqual(review.update(connection, 'tick'), sit_window._WAITING_FOR_REVIEW)

    def test_reset_and_launch_are_mutually_exclusive(self):
        import sit_window
        review = sit_window.BackgroundReview(Mock(current=lambda:None), threading.Event())
        connection = Mock()
        entered, release = threading.Event(), threading.Event()
        def hold(*args,**kwargs):
            entered.set()
            release.wait(2)
        connection.reset.side_effect = hold
        reset = threading.Thread(target=review.reset_binding,args=(connection,))
        reset.start()
        self.assertTrue(entered.wait(1))
        self.assertFalse(review.start_manual(URL))
        release.set()
        reset.join(2)
        self.assertIsNone(review.thread)
        entered.clear()
        release.clear()
        with patch('review_adapter.reserve_dispatch'), patch('review_window.execute',side_effect=hold):
            review.start_manual(URL)
            self.assertTrue(entered.wait(1))
            with self.assertRaises(RuntimeError):
                review.reset_binding(connection)
            release.set()
            review.thread.join(2)
        connection.reset.assert_called_once()

    def test_rejects_foreign_peer_and_releases_pipe(self):
        import _winapi
        with tempfile.TemporaryDirectory() as folder:
            owner = review_window.WindowChannel(folder)
            self.assertTrue(owner.claim(None,None))
            try:
                with patch('review_window._check_peer',side_effect=OSError), patch.object(_winapi,'WriteFile') as send:
                    with self.assertRaises(OSError):
                        review_window.WindowChannel(folder).claim(URL,None)
                    send.assert_not_called()
                    accept=Mock()
                    owner.poll(accept)
                    accept.assert_not_called()
            finally:
                owner.close()

    def test_crashed_pipe_owner_does_not_leave_replayable_work(self):
        import subprocess
        with tempfile.TemporaryDirectory() as folder:
            script = ("import sys;from review_window import WindowChannel;"
                      "owner=WindowChannel(sys.argv[1]);assert owner.claim(None,None);sys.exit(17)")
            child = subprocess.run([sys.executable, '-B', '-c', script, folder], timeout=8,
                                   cwd=Path(__file__).parent, creationflags=subprocess.CREATE_NO_WINDOW)
            self.assertEqual(child.returncode,17)
            owner = review_window.WindowChannel(folder)
            try:
                self.assertTrue(owner.claim(None,None))
                accept = Mock()
                owner.poll(accept)
                accept.assert_not_called()
            finally:
                owner.close()

    def test_native_window_cold_open_background_and_repeated_protocol(self):
        import gc
        for mode in ('cold','open','background'):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as folder:
                self._window(Path(folder), mode)
            # Dispose the previous Tcl interpreter on the UI thread before starting another.
            gc.collect()

    def _window(self,data,mode):
        import subprocess
        import sit_window

        root = tk.Tk()
        url = URL.replace('e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef')
        installed = Mock(frozen=True, executable=str(data/'OpsPlatformAgent/app/agent.exe'))
        binding = 'a'*64 if mode=='background' else None
        observed, errors, clients = [], [], []
        finished = threading.Event()
        panels = []
        real_panel = review_window.TaskPanel
        def capture(*args):
            panels.append(real_panel(*args))
            return panels[-1]
        def run(url, publish, **kwargs):
            observed.append(('worker',url))
            publish('ready')
            if finished.wait(5):
                publish('finished')
        def close():
            root.tk.call(root.protocol('WM_DELETE_WINDOW'))
        def post(url):
            script = ("import sys;from review_window import WindowChannel;"
                      "assert not WindowChannel(sys.argv[1]).claim(sys.argv[2] or None,None)")
            clients.append(subprocess.Popen([sys.executable,'-B','-c',script,str(data),url],
                                            cwd=Path(__file__).parent,creationflags=subprocess.CREATE_NO_WINDOW))
        def begin():
            observed.append(('initial',root.state()))
            if mode!='cold':
                post(url)
        def check():
            panel = panels[0]
            if 'HCO 复查 · 复查工具运行中' in panel.heading.get() and not finished.is_set():
                if not any(item[0]=='minimized' for item in observed):
                    observed.append(('active',root.state()))
                    close()
                    observed.append(('minimized',root.state()))
                    post(url)
                elif root.state()=='normal':
                    finished.set()
            elif '已结束' in panel.heading.get():
                if not any(item[0]=='result' for item in observed):
                    observed.append(('result',panel.task.get()))
                    post(url)
                    post('')
                elif all(p.poll() is not None for p in clients):
                    close()
                    return
            root.after(50,check)
        def fail(*args):
            errors.append(args)
            finished.set()
            root.destroy()
        root.report_callback_exception=fail
        root.after(250,begin)
        root.after(300,check)
        root.after(8000,fail,'timeout')
        try:
            with patch('client_update.check_release', return_value=('synthetic', False)), patch('tkinter.Tk',return_value=root) as create, patch('review_window.TaskPanel',side_effect=capture), \
                    patch('sit_connection.Connection') as connection, patch('review_adapter.reserve_dispatch'), \
                    patch('review_window.execute',side_effect=run) as launch, \
                    patch('sit_window.sys',installed), patch.dict(os.environ,LOCALAPPDATA=str(data)), \
                    patch('review_startup.Startup') as startup, patch('sit_window.ensure_private_data_dir',return_value=data):
                startup.return_value.current.return_value=binding
                connection.return_value.current_binding.return_value=None
                connection.return_value.tick.return_value='已连接上海 SIT'
                if mode=='cold':
                    review_window.run_review_window(url)
                else:
                    sit_window.run_sit_window(background=binding)
                self.assertFalse(errors,(errors,observed))
                create.assert_called_once()
                launch.assert_called_once()
                self.assertIn(('initial','iconic' if mode=='background' else 'normal'),observed)
                self.assertIn(('worker',url),observed)
                self.assertIn(('active','normal'),observed)
                self.assertIn(('minimized','iconic'),observed)
                self.assertIn(('result','任务编号  synthetic-task'),observed)
                self.assertEqual([p.wait(8) for p in clients],[0]*len(clients))
        finally:
            finished.set()
            for process in clients:
                process.wait(8)
        next_owner = review_window.WindowChannel(data)
        try:
            self.assertTrue(next_owner.claim(None,None))
        finally:
            next_owner.close()

if __name__ == '__main__':
    unittest.main()

"""Real native window smoke test with a private empty directory, no SIT writes."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace

import sit_window

from test_native_ui import user32, wait_for, find_window, find_child


class SITWindowTests(unittest.TestCase):
    def test_first_directory_check_failure_starts_neither_worker_nor_ui(self):
        with patch.object(sit_window,'ensure_private_data_dir',side_effect=RuntimeError('FIRST_ACL_REQUIRED')),\
             patch.object(sit_window.threading,'Thread') as thread,patch.object(sit_window.tk,'Tk') as root:
            with self.assertRaisesRegex(RuntimeError,'FIRST_ACL_REQUIRED'):
                sit_window.run_sit_window()
            thread.assert_not_called();root.assert_not_called()

    def exercise_worker_ui_order(self, failure=None):
        main=threading.get_ident()
        entered,release,closed=threading.Event(),threading.Event(),threading.Event()
        events=[];enabled=[];errors=[];roots=[]
        def on_ui():
            self.assertEqual(threading.get_ident(),main,'后台连接线程不得访问Tk')
        class Connection:
            def __init__(connection,data):
                self.assertNotEqual(threading.get_ident(),main)
                connection.owner=threading.get_ident()
                events.append('connection_started');entered.set()
                if not release.wait(2):raise RuntimeError('fixture readiness not released')
                if failure=='connection':raise RuntimeError('synthetic recovery failure')
            def tick(connection):
                self.assertEqual(threading.get_ident(),connection.owner)
                return '尚未绑定设备，请连接上海 SIT。'
            def close(connection):
                self.assertEqual(threading.get_ident(),connection.owner)
                closed.set()
        class Root:
            def __init__(window):
                on_ui();self.assertTrue(entered.wait(1),'连接线程必须在Tk创建前启动')
                events.append('tk_started');window.destroyed=False;window.pending=[];roots.append(window)
                if failure=='tk':
                    release.set();raise RuntimeError('synthetic Tk failure')
            def title(window,*args):on_ui()
            def protocol(window,name,callback):on_ui();window.close=callback
            def after(window,delay,callback):
                on_ui()
                if delay==100:window.pending.append(callback)
            def destroy(window):on_ui();window.destroyed=True
            def mainloop(window):
                on_ui();self.assertEqual(enabled,[False],'未ready时按钮必须保持禁用')
                self.assertFalse(release.is_set(),'连接准备必须能与布局并行')
                release.set();closing=False;deadline=time.monotonic()+3
                while not window.destroyed and time.monotonic()<deadline:
                    if window.pending:window.pending.pop(0)()
                    if failure!='connection' and enabled[-1] and not closing:
                        closing=True;window.close()
                    time.sleep(.005)
                self.assertTrue(window.destroyed,'关闭消息必须自然结束窗口')
        class Buttons:
            def __init__(buttons,*args,**kwargs):on_ui()
            def set_enabled(buttons,value):on_ui();enabled.append(value)
        class Value:
            def __init__(variable,**kwargs):on_ui()
            def set(variable,*args):on_ui()
        def first_acl(path):
            on_ui();events.append('first_acl');return path
        def layout(*args):
            on_ui()
            if failure=='layout':release.set();raise RuntimeError('synthetic layout failure')
            return object()
        def show_error(*args,**kwargs):on_ui();errors.append(args)
        fake_tk=SimpleNamespace(Tk=Root,StringVar=Value,TclError=RuntimeError)
        with patch('sit_connection.Connection',Connection),patch.object(sit_window,'ensure_private_data_dir',first_acl),\
             patch.object(sit_window,'tk',fake_tk),patch.object(sit_window,'window_body',layout),\
             patch.object(sit_window,'heading',lambda *args:on_ui()),patch.object(sit_window,'version_label',lambda *args:on_ui()),\
             patch.object(sit_window,'NativeButtons',Buttons),patch.object(sit_window,'StatusSurface',lambda *args:SimpleNamespace(connected=lambda *args:on_ui())),\
             patch.object(sit_window.messagebox,'showerror',show_error):
            if failure in ('tk','layout'):
                with self.assertRaisesRegex(RuntimeError,'synthetic'):
                    sit_window.run_sit_window()
            else:sit_window.run_sit_window()
        self.assertEqual(events[:3],['first_acl','connection_started','tk_started'])
        if failure=='connection':
            self.assertFalse(any(enabled));self.assertEqual(len(errors),1)
        else:self.assertTrue(closed.is_set(),'所有者线程必须关闭Connection并释放其锁')
        self.assertFalse(any(thread.name=='ops-sit-connection' for thread in threading.enumerate()))

    def test_connection_prepares_before_ui_but_buttons_wait_for_ready_and_close(self):
        self.exercise_worker_ui_order()

    def test_connection_failure_never_enables_buttons_and_shows_original_failure(self):
        self.exercise_worker_ui_order('connection')

    def test_tk_or_layout_failure_closes_started_connection_on_owner_thread(self):
        for failure in ('tk','layout'):
            with self.subTest(failure=failure):self.exercise_worker_ui_order(failure)

    def test_default_installed_entry_and_restart_never_create_a_mock_journal(self):
        with tempfile.TemporaryDirectory() as folder:
            data = Path(folder) / "OpsPlatformAgent" / "data"
            exe = os.environ.get("AGENT_SIT_UI_TEST_EXE")
            command = [exe] if exe else [sys.executable, "-B", "app.py"]
            for _ in range(2):
                proc = subprocess.Popen(command, cwd=Path(__file__).parent,
                                        env=dict(os.environ, LOCALAPPDATA=folder),
                                        stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                try:
                    top = wait_for(lambda: find_window(proc.pid, "员工机客户端", exe), timeout=30)
                    for label in ("连接上海 SIT", "重新绑定", "打开工作站"):
                        self.assertTrue(wait_for(lambda: find_child(top, label)))
                    # No click: startup must not generate a proof, identity or task.
                    wait_for(lambda: (data / "connection.lock").exists())
                    for name in ("journal.db", "network.db", "device-identity.dpapi", "pending-device-binding.dpapi"):
                        self.assertFalse((data / name).exists())
                    user32.PostMessageW(top, 0x10, 0, 0)
                    proc.wait(timeout=15)
                    self.assertEqual(proc.returncode, 0, proc.stderr.read().decode(errors="replace"))
                finally:
                    if proc.poll() is None:
                        proc.terminate()
                        proc.wait(timeout=10)
                    proc.stdout.close()
                    proc.stderr.close()


if __name__ == "__main__":
    unittest.main()

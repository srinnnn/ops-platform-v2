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

class SITWindowTests(unittest.TestCase):
    def test_reset_is_disabled_only_for_confirmed_empty_connection(self):
        for status in ("尚未绑定设备，请连接上海 SIT。", "原本机连接已解除，请点击连接上海 SIT。",
                       "已清除本机设备绑定，可重新连接上海 SIT；历史执行记录保持不变。"):
            self.assertFalse(sit_window._can_rebind(status))
        for status in ("等待本人在公司登录页面确认设备；原绑定请求保持不变。",
                       "绑定暂未完成或身份未能安全保存；原请求已保留，将使用同一证明继续。",
                       "已连接上海 SIT", "设备登录已到期；身份记录已保留，请核实后重新绑定。"):
            self.assertTrue(sit_window._can_rebind(status))

    def test_primary_action_matches_connection_and_preserves_recovery_instructions(self):
        self.assertEqual(sit_window._connection_view("已连接上海 SIT")[0], 1)
        self.assertEqual(sit_window._connection_view("尚未绑定设备，请连接上海 SIT。")[0], 0)
        primary, text = sit_window._connection_view("设备登录已到期；身份记录已保留，请核实后重新绑定。")
        self.assertEqual(primary, 2)
        self.assertIn("重新绑定", text)
        self.assertIn("保留", text)
        for message in ("设备授权已停用或待核实；身份记录已保留，请核实权限后重新绑定。",
                        "本机设备记录已过期或无法安全读取；原记录已保留，请核实后重新绑定。"):
            self.assertEqual(sit_window._connection_view(message), (2, message))
        self.assertEqual(sit_window._connection_view("请检查网络与设备连接。")[0], 0)

    def test_dispatch_preserves_last_result_without_claiming_offline_pickup(self):
        for status, outcome in ((sit_window._FINISHED_WAITING, "已结束"),
                                (sit_window._REJECTED_WAITING, "结果待确认，请勿重复提交")):
            message, action, enabled = sit_window._background_view(status, True, False, False)
            self.assertIn(outcome, message)
            self.assertIn("连接恢复", message)
            self.assertNotIn("等待下一项", message)
            self.assertEqual((action, enabled), ("关闭登录自启", True))
            self.assertEqual(sit_window._background_view(status, True, False, True)[0], status)

    def test_background_state_cannot_claim_waiting_for_work_when_offline(self):
        from unittest.mock import Mock
        startup, connection = Mock(), Mock()
        startup.current.return_value = connection.current_binding.return_value = 'a'*64
        connection.take_review.return_value = None
        with patch('review_adapter.reserve_dispatch'):
            waiting = sit_window.BackgroundReview(startup, threading.Event()).update(connection, 'tick')
        self.assertIn("等待本人已确认的复查任务", waiting)
        message, action, enabled = sit_window._background_view(waiting, True, False, False)
        self.assertNotIn("等待本人已确认", message)
        self.assertIn("连接恢复", message)
        self.assertIn("等待本人已确认的复查任务", sit_window._background_view(waiting, True, False, True)[0])
        self.assertEqual(action, "关闭登录自启")
        self.assertTrue(enabled)
        self.assertFalse(sit_window._background_view("连接后自动接收本人已确认的任务。", False, False, False)[2])
        self.assertTrue(sit_window._background_view("连接后自动接收本人已确认的任务。", False, False, True)[2])
        running = "正在执行本人已确认的复查任务。"
        self.assertEqual(sit_window._background_view(running, True, True, False), (running, action, True))
        self.assertFalse(sit_window._background_view("正在停止本机执行…", False, True, True)[2])

    def test_first_directory_check_failure_starts_neither_worker_nor_ui(self):
        with patch.object(sit_window, 'ensure_private_data_dir', side_effect=RuntimeError('FIRST_ACL_REQUIRED')), patch.object(sit_window.threading, 'Thread') as thread, patch.object(sit_window.tk, 'Tk') as root:
            with self.assertRaisesRegex(RuntimeError, 'FIRST_ACL_REQUIRED'):
                sit_window.run_sit_window()
            thread.assert_not_called()
            root.assert_not_called()

    def exercise_worker_ui_order(self, failure=None):
        main = threading.get_ident()
        entered, release, closed = (threading.Event(), threading.Event(), threading.Event())
        events = []
        enabled = []
        errors = []
        roots = []

        def on_ui():
            self.assertEqual(threading.get_ident(), main, '后台连接线程不得访问Tk')

        class Connection:

            def __init__(connection, data):
                self.assertNotEqual(threading.get_ident(), main)
                connection.owner = threading.get_ident()
                events.append('connection_started')
                entered.set()
                if not release.wait(2):
                    raise RuntimeError('fixture readiness not released')
                if failure == 'connection':
                    raise RuntimeError('synthetic recovery failure')

            def tick(connection):
                self.assertEqual(threading.get_ident(), connection.owner)
                return '尚未绑定设备，请连接上海 SIT。'

            def close(connection):
                self.assertEqual(threading.get_ident(), connection.owner)
                closed.set()

        class Root:

            def __init__(window):
                on_ui()
                self.assertTrue(entered.wait(1), '连接线程必须在Tk创建前启动')
                events.append('tk_started')
                window.destroyed = False
                window.pending = []
                roots.append(window)
                if failure == 'tk':
                    release.set()
                    raise RuntimeError('synthetic Tk failure')

            def title(window, *args):
                on_ui()

            geometry = minsize = update_idletasks = title

            def winfo_reqheight(window):
                return 500

            def protocol(window, name, callback):
                on_ui()
                window.close = callback

            def after(window, delay, callback):
                on_ui()
                if delay == 100:
                    window.pending.append(callback)

            def destroy(window):
                on_ui()
                window.destroyed = True

            def mainloop(window):
                on_ui()
                self.assertEqual(enabled, [False], '未ready时按钮必须保持禁用')
                self.assertFalse(release.is_set(), '连接准备必须能与布局并行')
                release.set()
                closing = False
                deadline = time.monotonic() + 3
                while not window.destroyed and time.monotonic() < deadline:
                    if window.pending:
                        window.pending.pop(0)()
                    if failure != 'connection' and enabled[-1] and (not closing):
                        closing = True
                        window.close()
                    time.sleep(0.005)
                self.assertTrue(window.destroyed, '关闭消息必须自然结束窗口')

        class Buttons:

            def __init__(buttons, *args, **kwargs):
                on_ui()

            def set_enabled(buttons, value):
                on_ui()
                enabled.append(value)

            def set_primary(buttons, index):
                on_ui()

            def set_label(buttons, index, text):
                on_ui()

            def set_item_enabled(buttons, index, enabled):
                on_ui()

        class Value:

            def __init__(variable, **kwargs):
                on_ui()

            def set(variable, *args):
                on_ui()

        def first_acl(path):
            on_ui()
            events.append('first_acl')
            return path

        def layout(*args):
            on_ui()
            if failure == 'layout':
                release.set()
                raise RuntimeError('synthetic layout failure')
            return object()

        def show_error(*args, **kwargs):
            on_ui()
            errors.append(args)
        fake_tk = SimpleNamespace(Tk=Root, StringVar=Value, TclError=RuntimeError)
        surface = SimpleNamespace(connected=lambda *args: on_ui(), configure=lambda **kwargs: on_ui())
        with patch('sit_connection.Connection', Connection), patch.object(sit_window, 'ensure_private_data_dir', first_acl), patch.object(sit_window, 'tk', fake_tk), patch.object(sit_window, 'window_body', layout), patch.object(sit_window, 'version_label', lambda *args: on_ui()), patch.object(sit_window, 'NativeButtons', Buttons), patch.object(sit_window, 'StatusSurface', lambda *args, **kwargs: surface), patch.object(sit_window.messagebox, 'showerror', show_error):
            if failure in ('tk', 'layout'):
                with self.assertRaisesRegex(RuntimeError, 'synthetic'):
                    sit_window.run_sit_window()
            else:
                sit_window.run_sit_window()
        self.assertEqual(events[:3], ['first_acl', 'connection_started', 'tk_started'])
        if failure == 'connection':
            self.assertFalse(any(enabled))
            self.assertEqual(len(errors), 1)
        else:
            self.assertTrue(closed.is_set(), '所有者线程必须关闭Connection并释放其锁')
        self.assertFalse(any((thread.name == 'ops-sit-connection' for thread in threading.enumerate())))

    def test_connection_prepares_before_ui_but_buttons_wait_for_ready_and_close(self):
        self.exercise_worker_ui_order()

    def test_connection_failure_never_enables_buttons_and_shows_original_failure(self):
        self.exercise_worker_ui_order('connection')

    def test_tk_or_layout_failure_closes_started_connection_on_owner_thread(self):
        for failure in ('tk', 'layout'):
            with self.subTest(failure=failure):
                self.exercise_worker_ui_order(failure)

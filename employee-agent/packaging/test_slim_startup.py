"""Startup must not unpack or install until the employee chooses an action."""
import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest.mock import Mock, patch

import installer


def bootstrap():
    spec = importlib.util.spec_from_file_location('startup_under_test', Path(__file__).with_name('slim_setup_entry.py'))
    module = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, {'slim_transport_metadata': types.SimpleNamespace(TRANSPORT_SHA256='0' * 64)}):
        spec.loader.exec_module(module)
    return module


class SlimStartupTests(unittest.TestCase):
    def test_open_and_uninstall_never_restore(self):
        for args in ([], ['uninstall']):
            with self.subTest(args=args):
                entry = bootstrap()
                with patch.object(sys, 'argv', ['setup'] + args), patch.object(entry, 'restore') as restore, \
                        patch.object(installer, 'main', return_value=0) as main:
                    self.assertEqual(entry.main(), 0)
                    restore.assert_not_called()
                    main.assert_called_once()

    def test_verify_only_preserves_full_original_checks(self):
        entry = bootstrap()
        with patch.object(sys, 'argv', ['setup', '--verify-only']), patch.object(entry, 'restore') as restore, \
                patch.object(installer, 'review_release') as verify, patch.object(installer, 'main') as main:
            self.assertEqual(entry.main(), 0)
            restore.assert_called_once()
            verify.assert_called_once()
            main.assert_not_called()

    def test_prepare_is_cached_only_after_success_and_cleaned_after_ui(self):
        entry = bootstrap()
        roots = []
        def restore(archive, sha, root):
            roots.append(root)
            if len(roots) == 1:
                (root / 'partial').write_bytes(b'partial')
                raise ValueError('invalid release')
            (root / 'agent.exe').write_bytes(b'synthetic')
        def ui(**kwargs):
            prepare = kwargs['prepare_source']
            with self.assertRaises(ValueError):
                prepare()
            source = prepare()
            self.assertEqual(source.read_bytes(), b'synthetic')
            self.assertEqual(prepare(), source)
            self.assertNotEqual(roots[0], roots[1])
            return 0
        with patch.object(sys, 'argv', ['setup']), patch.object(entry, 'restore', side_effect=restore), \
                patch.object(installer, 'main', side_effect=ui):
            self.assertEqual(entry.main(), 0)
        self.assertEqual(len(roots), 2)
        self.assertTrue(all(not root.exists() for root in roots))

    def test_prepare_failure_cannot_call_install(self):
        with tempfile.TemporaryDirectory() as local, patch.dict(os.environ, {'LOCALAPPDATA': local}), \
                patch.object(sys, 'argv', ['setup', 'install']), patch.object(installer, 'install') as install:
            prepare = Mock(side_effect=ValueError('invalid transport'))
            self.assertEqual(installer.main(prepare_source=prepare), 1)
            install.assert_not_called()

    def test_cli_install_and_upgrade_use_prepared_source(self):
        for action in ('install', 'upgrade'):
            with self.subTest(action=action), tempfile.TemporaryDirectory() as local, \
                    patch.dict(os.environ, {'LOCALAPPDATA': local}), patch.object(sys, 'argv', ['setup', action]), \
                    patch.object(installer, action, return_value='ok') as apply:
                source = Path(local) / 'release/agent.exe'
                prepare = Mock(return_value=source)
                self.assertEqual(installer.main(prepare_source=prepare), 0)
                prepare.assert_called_once_with()
                self.assertEqual(apply.call_args.args[0], source)

    def test_window_stays_responsive_and_busy_close_does_not_interrupt(self):
        import tkinter as tk
        window = tk.Tk()
        window.withdraw()
        captured = {}
        enabled = []
        release = threading.Event()
        started = threading.Event()
        main_thread = threading.get_ident()

        class Buttons:
            def __init__(self, frame, items, **kwargs):
                captured.update(items)
            def set_enabled(self, value):
                self_thread = threading.get_ident()
                if self_thread != main_thread:
                    raise AssertionError('Tk updated from worker')
                enabled.append(value)

        def prepare():
            self.assertNotEqual(threading.get_ident(), main_thread)
            started.set()
            if not release.wait(3):
                raise RuntimeError('test deadline')
            return Path('synthetic-agent.exe')

        def drive():
            captured['安装或升级']()
            self.assertEqual(enabled, [False])
            captured['安装或升级']()  # duplicate action while busy
            window.tk.call(window.protocol('WM_DELETE_WINDOW'))
            self.assertTrue(window.winfo_exists())
            self.assertTrue(started.wait(1))
            release.set()
            deadline = time.monotonic() + 3
            def finish():
                if enabled == [False, True]:
                    window.destroy()
                elif time.monotonic() > deadline:
                    window.destroy()
                    self.fail('worker did not finish')
                else:
                    window.after(20, finish)
            window.after(20, finish)

        errors = []
        window.report_callback_exception = lambda *error: errors.append(error)
        window.after(0, drive)
        with tempfile.TemporaryDirectory() as local, patch.object(tk, 'Tk', return_value=window), \
                patch('tkinter.messagebox.askyesno', return_value=True), \
                patch('native_buttons.NativeButtons', Buttons), patch.object(installer, 'install', return_value='安装完成') as install:
            installer.graphical_install(Path('unused'), Path(local) / 'app', prepare_source=prepare)
        self.assertFalse(errors)
        self.assertEqual(enabled, [False, True])
        install.assert_called_once()


if __name__ == '__main__':
    unittest.main()

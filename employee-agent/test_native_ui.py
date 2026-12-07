import ctypes
from contextlib import closing
from ctypes import wintypes
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import threading
import unittest
from mock_core_http import create_server

user32 = ctypes.WinDLL("user32", use_last_error=True)
CALLBACK = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
user32.EnumWindows.argtypes = [CALLBACK, wintypes.LPARAM]
user32.EnumChildWindows.argtypes = [wintypes.HWND, CALLBACK, wintypes.LPARAM]
user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]


def child_of(child_pid, parent_pid):
    class ProcessBasicInformation(ctypes.Structure):
        _fields_ = [("reserved1", ctypes.c_void_p), ("peb", ctypes.c_void_p),
                    ("reserved2", ctypes.c_void_p * 2), ("process_id", ctypes.c_void_p),
                    ("parent_id", ctypes.c_void_p)]
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.OpenProcess(0x1000, False, child_pid)
    if not handle:
        return False
    try:
        info = ProcessBasicInformation()
        ntdll = ctypes.WinDLL("ntdll")
        ntdll.NtQueryInformationProcess.argtypes = [wintypes.HANDLE, ctypes.c_ulong, ctypes.c_void_p, ctypes.c_ulong, ctypes.c_void_p]
        return ntdll.NtQueryInformationProcess(handle, 0, ctypes.byref(info), ctypes.sizeof(info), None) == 0 and info.parent_id == parent_pid
    finally:
        kernel.CloseHandle(handle)


def wait_for(fn, timeout=12):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        result = fn()
        if result:
            return result
        time.sleep(0.1)
    raise AssertionError("expected window or state did not appear")


def title(hwnd):
    buf = ctypes.create_unicode_buffer(256)
    user32.GetWindowTextW(hwnd, buf, len(buf))
    return buf.value


def find_window(pid, name, exe=None):
    found = []
    @CALLBACK
    def visit(hwnd, unused):
        if title(hwnd) != name:
            return True
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        matches = owner.value == pid or child_of(owner.value, pid)
        if not matches and exe:
            kernel = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel.OpenProcess.restype = wintypes.HANDLE
            kernel.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
            kernel.CloseHandle.argtypes = [wintypes.HANDLE]
            handle = kernel.OpenProcess(0x1000, False, owner.value)
            if handle:
                try:
                    buf = ctypes.create_unicode_buffer(32768)
                    length = wintypes.DWORD(len(buf))
                    if kernel.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(length)):
                        matches = os.path.normcase(buf.value) == os.path.normcase(os.path.abspath(exe))
                finally:
                    kernel.CloseHandle(handle)
        if matches:
            found.append(hwnd)
        return True
    user32.EnumWindows(visit, 0)
    return found[0] if len(found) == 1 else None


def find_child(parent, name):
    found = []
    @CALLBACK
    def visit(hwnd, unused):
        if title(hwnd) == name:
            found.append(hwnd)
        return True
    user32.EnumChildWindows(parent, visit, 0)
    return found[0] if len(found) == 1 else None


class NativeUITests(unittest.TestCase):
    def test_restart_reuses_only_verified_own_data(self):
        with tempfile.TemporaryDirectory() as temp:
            env = dict(os.environ, LOCALAPPDATA=temp)
            command = [sys.executable, "-B", "app.py", "--local-simulation"]
            profile = Path(temp) / "OpsPlatformAgent" / "data" / "browser-profile"
            def chrome_running():
                script = ("$p = Get-CimInstance Win32_Process -Filter \"name='chrome.exe'\" | "
                          "Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:AGENT_TEST_PROFILE) "
                          "-and $_.CommandLine.Contains('--remote-debugging-pipe') }; if ($p) { exit 0 } else { exit 1 }")
                result = subprocess.run(["powershell", "-NoProfile", "-Command", script],
                                        env=dict(env, AGENT_TEST_PROFILE=str(profile)), capture_output=True,
                                        creationflags=subprocess.CREATE_NO_WINDOW)
                return result.returncode == 0
            def open_browser(top):
                user32.PostMessageW(wait_for(lambda: find_child(top, "打开浏览器")), 0xF5, 0, 0)
                wait_for(chrome_running, timeout=30)
            def start():
                return subprocess.Popen(command, cwd=Path(__file__).parent, env=env,
                                        stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            first = start()
            try:
                top = wait_for(lambda: find_window(first.pid, "员工机客户端（本地测试）"))
                button = wait_for(lambda: find_child(top, "运行本地测试"))
                user32.PostMessageW(button, 0xF5, 0, 0)
                dialog = wait_for(lambda: find_window(first.pid, "确认测试"))
                user32.PostMessageW(dialog, 0x111, 6, 0)
                dbpath = Path(temp) / "OpsPlatformAgent" / "data" / "journal.db"
                def completed():
                    with closing(sqlite3.connect(dbpath)) as db:
                        return db.execute("SELECT status FROM executions WHERE execution_id='synthetic-001'").fetchone() == ("COMPLETED",)
                wait_for(completed)
                open_browser(top)
                user32.PostMessageW(top, 0x10, 0, 0)
                first.wait(timeout=10)
                self.assertEqual(first.returncode, 0)
                wait_for(lambda: not chrome_running(), timeout=30)
            finally:
                if first.poll() is None:
                    first.terminate(); first.wait(timeout=10)
                first.stdout.close(); first.stderr.close()
            second = start()
            try:
                top = wait_for(lambda: find_window(second.pid, "员工机客户端（本地测试）"), timeout=30)
                self.assertTrue(wait_for(lambda: find_child(top, "运行本地测试")))
                self.assertIsNone(second.poll())
                self.assertTrue(completed())
                open_browser(top)
                user32.PostMessageW(top, 0x10, 0, 0)
                second.wait(timeout=10)
                self.assertEqual(second.returncode, 0, second.stderr.read().decode(errors="replace"))
                self.assertTrue(completed())
                wait_for(lambda: not chrome_running(), timeout=30)
            finally:
                if second.poll() is None:
                    second.terminate(); second.wait(timeout=10)
                second.stdout.close(); second.stderr.close()

    def test_data_junction_rejected_before_any_write(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            local = base / "local"
            local.mkdir()
            target = base / "target"
            target.mkdir()
            link = local / "OpsPlatformAgent"
            created = subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], capture_output=True)
            self.assertEqual(created.returncode, 0)
            try:
                env = dict(os.environ, LOCALAPPDATA=str(local))
                proc = subprocess.Popen([sys.executable, "-B", "app.py"], cwd=Path(__file__).parent,
                                        env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                try:
                    dialog = wait_for(lambda: find_window(proc.pid, "无法启动"))
                    self.assertTrue(user32.PostMessageW(dialog, 0x10, 0, 0))
                    proc.wait(timeout=10)
                    self.assertNotEqual(proc.returncode, 0)
                    self.assertEqual(list(target.iterdir()), [])
                finally:
                    if proc.poll() is None:
                        proc.terminate()
                        proc.wait(timeout=10)
                    proc.stdout.close()
                    proc.stderr.close()
            finally:
                link.rmdir()

    def test_buttons_confirmation_completion_and_close(self):
        self.exercise(None)

    def test_network_mock_window_confirmation_and_status(self):
        server = create_server()
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            self.exercise("http://127.0.0.1:%d" % server.server_port)
            self.assertEqual(server.core.state, "EXECUTION_COMPLETED")
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def exercise(self, origin):
        with tempfile.TemporaryDirectory() as temp:
            env = dict(os.environ, LOCALAPPDATA=temp)
            exe = os.environ.get("AGENT_UI_TEST_EXE")
            command = [exe] if exe else [sys.executable, "-B", "-X", "faulthandler", "app.py"]
            if origin:
                command += ["--mock-core", origin]
            else:
                command += ["--local-simulation"]
            proc = subprocess.Popen(command,
                                    cwd=Path(__file__).parent, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                top = wait_for(lambda: find_window(proc.pid, "员工机客户端（本地测试）", exe), timeout=30)
                self.assertTrue(wait_for(lambda: find_child(top, "打开浏览器")))
                button = wait_for(lambda: find_child(top, "运行本地测试"))
                self.assertTrue(user32.PostMessageW(button, 0xF5, 0, 0))
                dialog = wait_for(lambda: find_window(proc.pid, "确认测试", exe))
                self.assertTrue(user32.PostMessageW(dialog, 0x111, 6, 0))
                dbpath = Path(temp) / "OpsPlatformAgent" / "data" / ("network.db" if origin else "journal.db")
                def completed():
                    if not dbpath.exists():
                        return False
                    with closing(sqlite3.connect(dbpath)) as db:
                        if origin:
                            return db.execute("SELECT last_status,blocked FROM state WHERE id=1").fetchone() == ("OUTCOME_UNKNOWN", 1)
                        return db.execute("SELECT status FROM executions WHERE execution_id='synthetic-001'").fetchone() == ("COMPLETED",)
                wait_for(completed)
                self.assertIsNone(proc.poll(), "application exited before window close")
                self.assertTrue(user32.PostMessageW(top, 0x10, 0, 0))
                proc.wait(timeout=10)
                self.assertEqual(proc.returncode, 0, proc.stderr.read().decode(errors="replace"))
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait(timeout=10)
                proc.stdout.close()
                proc.stderr.close()


if __name__ == "__main__":
    unittest.main()

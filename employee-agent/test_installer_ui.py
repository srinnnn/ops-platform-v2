import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import winreg

from test_native_ui import user32, wait_for, find_window, find_child

UNINSTALL_KEY = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\OpsPlatformEmployeeAgent"


def uninstall_registration():
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, UNINSTALL_KEY) as key:
            return winreg.QueryValueEx(key, "UninstallString")[0], winreg.QueryValueEx(key, "PublisherMarker")[0]
    except FileNotFoundError:
        return None


class InstallerUITests(unittest.TestCase):
    def test_graphical_upgrade_preserves_personal_data(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            source = base / "source.exe"
            target = base / "app"
            env = dict(os.environ, LOCALAPPDATA=temp)
            def run_setup(payload):
                source.write_bytes(payload)
                command = [sys.executable, "-B", "-c",
                           "from installer import graphical_install; import sys; graphical_install(sys.argv[1],sys.argv[2])",
                           str(source), str(target)]
                proc = subprocess.Popen(command, cwd=Path(__file__).parent / "packaging", env=env,
                                        stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                try:
                    top = wait_for(lambda: find_window(proc.pid, "员工机客户端安装程序"))
                    button = wait_for(lambda: find_child(top, "安装或升级"))
                    self.assertTrue(user32.PostMessageW(button, 0xF5, 0, 0))
                    dialog = wait_for(lambda: find_window(proc.pid, "请确认"))
                    self.assertTrue(user32.PostMessageW(dialog, 0x111, 6, 0))
                    wait_for(lambda: (target / "agent.exe").exists() and (target / "agent.exe").read_bytes() == payload)
                    self.assertTrue(user32.PostMessageW(top, 0x10, 0, 0))
                    proc.wait(timeout=10)
                    self.assertEqual(proc.returncode, 0, proc.stderr.read().decode(errors="replace"))
                finally:
                    if proc.poll() is None:
                        proc.terminate()
                        proc.wait(timeout=10)
                    proc.stdout.close()
                    proc.stderr.close()
            run_setup(b"old")
            personal = target / "browser-profile" / "synthetic.txt"
            personal.parent.mkdir()
            personal.write_text("keep", encoding="utf-8")
            run_setup(b"new")
            self.assertEqual(personal.read_text(encoding="utf-8"), "keep")

    def test_graphical_install_uninstall_preserves_user_data(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            source = base / "source.exe"
            source.write_bytes(b"synthetic client")
            exe = os.environ.get("AGENT_INSTALLER_TEST_EXE")
            if exe and uninstall_registration() is not None:
                self.skipTest("existing system uninstall entry must not be changed by a test")
            target = base / "OpsPlatformAgent" / "app" if exe else base / "app"
            command = [exe] if exe else [sys.executable, "-B", "-c",
                       "from installer import graphical_install; import sys; graphical_install(sys.argv[1],sys.argv[2])",
                       str(source), str(target)]
            proc = subprocess.Popen(command, cwd=Path(__file__).parent / "packaging",
                                    env=dict(os.environ, LOCALAPPDATA=temp), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                top = wait_for(lambda: find_window(proc.pid, "员工机客户端安装程序", exe), timeout=30)
                button = wait_for(lambda: find_child(top, "安装或升级"))
                self.assertTrue(user32.PostMessageW(button, 0xF5, 0, 0))
                dialog = wait_for(lambda: find_window(proc.pid, "请确认", exe))
                self.assertTrue(user32.PostMessageW(dialog, 0x111, 6, 0))
                wait_for(lambda: (target / "agent.exe").exists())
                if exe:
                    registration = wait_for(uninstall_registration)
                    self.assertEqual(registration[1], "OpsPlatformEmployeeAgent-v1")
                    self.assertIn(str(base).lower(), registration[0].lower())
                personal = target / "browser-profile" / "synthetic.txt"
                personal.parent.mkdir()
                personal.write_text("keep", encoding="utf-8")
                button = wait_for(lambda: find_child(top, "卸载"))
                self.assertTrue(user32.PostMessageW(button, 0xF5, 0, 0))
                dialog = wait_for(lambda: find_window(proc.pid, "请确认", exe))
                self.assertTrue(user32.PostMessageW(dialog, 0x111, 6, 0))
                wait_for(lambda: not (target / "agent.exe").exists())
                if exe:
                    wait_for(lambda: uninstall_registration() is None)
                self.assertEqual(personal.read_text(encoding="utf-8"), "keep")
                self.assertTrue(user32.PostMessageW(top, 0x10, 0, 0))
                proc.wait(timeout=10)
                self.assertEqual(proc.returncode, 0, proc.stderr.read().decode(errors="replace"))
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait(timeout=10)
                proc.stdout.close()
                proc.stderr.close()
                if exe:
                    entry = uninstall_registration()
                    if entry and entry[1] == "OpsPlatformEmployeeAgent-v1" and str(base).lower() in entry[0].lower():
                        winreg.DeleteKey(winreg.HKEY_CURRENT_USER, UNINSTALL_KEY)

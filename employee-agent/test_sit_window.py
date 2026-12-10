"""Real native window smoke test with a private empty directory, no SIT writes."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from test_native_ui import user32, wait_for, find_window, find_child


class SITWindowTests(unittest.TestCase):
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

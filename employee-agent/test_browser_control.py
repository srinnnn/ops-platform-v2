import os
import tempfile
import subprocess
import unittest
import hashlib
import lzma
import sys
from types import SimpleNamespace
from unittest import mock
from pathlib import Path
from browser_control import BrowserControl, _pin_driver


@mock.patch.dict(os.environ)
class BrowserTests(unittest.TestCase):
    def test_internal_compressed_driver_restores_exact_verified_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            driver = root / 'driver'
            driver.mkdir()
            raw = b'synthetic-node'
            (driver / 'node.exe.xz').write_bytes(lzma.compress(raw))
            with mock.patch.dict(sys.modules, {'playwright': SimpleNamespace(__file__=str(root / '__init__.py'))}), mock.patch('browser_control._NODE_SHA256', hashlib.sha256(raw).hexdigest()):
                _pin_driver()
            self.assertEqual((driver / 'node.exe').read_bytes(), raw)

    def test_bad_compressed_driver_never_replaces_an_existing_runtime(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            driver = root / 'driver'
            driver.mkdir()
            (driver / 'node.exe.xz').write_bytes(lzma.compress(b'bad'))
            with mock.patch.dict(sys.modules, {'playwright': SimpleNamespace(__file__=str(root / '__init__.py'))}), mock.patch('browser_control._NODE_SHA256', '0' * 64):
                with self.assertRaisesRegex(RuntimeError, '完整性'):
                    _pin_driver()
                self.assertFalse((driver / 'node.exe').exists())
                (driver / 'node.exe').write_bytes(b'preserve-existing')
                with self.assertRaisesRegex(RuntimeError, '完整性'):
                    _pin_driver()
            self.assertEqual((driver / 'node.exe').read_bytes(), b'preserve-existing')


    def test_start_stops_before_browser_if_data_recheck_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            def reject():
                raise RuntimeError("unsafe ACL")
            controller = BrowserControl(directory, headless=True, verify_data=reject)
            with self.assertRaisesRegex(RuntimeError, "unsafe ACL"):
                controller.start()
            self.assertFalse(controller.profile.exists())
            self.assertIsNone(controller.playwright)

    def test_driver_ignores_inherited_override_and_checks_integrity(self):
        with mock.patch.dict(os.environ, {"PLAYWRIGHT_NODEJS_PATH": "untrusted.exe"}):
            _pin_driver()
            self.assertNotEqual(os.environ["PLAYWRIGHT_NODEJS_PATH"], "untrusted.exe")
        with mock.patch("browser_control._NODE_SHA256", "0" * 64):
            with self.assertRaises(RuntimeError):
                _pin_driver()

    def test_default_profile_rejected(self):
        path = Path(os.environ["LOCALAPPDATA"]) / "Google/Chrome/User Data"
        with self.assertRaises(ValueError):
            BrowserControl(path)

    def test_junction_profile_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            target = base / "target"
            target.mkdir()
            link = base / "browser-profile"
            result = subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], capture_output=True)
            self.assertEqual(result.returncode, 0)
            try:
                with self.assertRaises(ValueError):
                    BrowserControl(base)
            finally:
                link.rmdir()

    def test_chrome_with_isolated_profile(self):
        with tempfile.TemporaryDirectory() as directory:
            controller = BrowserControl(directory, headless=True)
            try:
                context = controller.start()
                page = context.new_page()
                page.set_content("<title>synthetic</title><button>hello</button>")
                self.assertEqual(page.title(), "synthetic")
                self.assertEqual(page.locator("button").inner_text(), "hello")
                self.assertFalse((controller.profile / "DevToolsActivePort").exists())
                env = dict(os.environ, AGENT_TEST_PROFILE=str(controller.profile))
                script = ("$p = Get-CimInstance Win32_Process -Filter \"name='chrome.exe'\" | "
                          "Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:AGENT_TEST_PROFILE) -and "
                          "$_.CommandLine.Contains('--remote-debugging-pipe') -and "
                          "-not $_.CommandLine.Contains('--remote-debugging-port') }; "
                          "if ($p) { exit 0 } else { exit 1 }")
                process = subprocess.run(["powershell", "-NoProfile", "-Command", script], env=env, capture_output=True)
                self.assertEqual(process.returncode, 0, "Chrome did not start with a debugging pipe")
                page.close()
            finally:
                controller.close()


if __name__ == "__main__":
    unittest.main()

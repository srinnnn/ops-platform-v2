"""Isolated Chrome/CDP smoke test with synthetic local content only."""
import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path


class BrowserSmoke(unittest.TestCase):
    def test_chrome_cdp_playwright(self):
        from playwright.sync_api import sync_playwright
        chrome = Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")) / "Google/Chrome/Application/chrome.exe"
        if not chrome.exists():
            self.skipTest("Chrome is not installed at the standard location")
        with tempfile.TemporaryDirectory() as folder:
            proc = subprocess.Popen([str(chrome), "--headless=new", "--disable-gpu", "--no-first-run",
                                     "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
                                     f"--user-data-dir={folder}", "about:blank"],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                active_port = Path(folder) / "DevToolsActivePort"
                deadline = time.monotonic() + 15
                while not active_port.exists() and time.monotonic() < deadline and proc.poll() is None:
                    time.sleep(0.1)
                self.assertTrue(active_port.exists(), "Chrome did not expose its local debugging port")
                port = int(active_port.read_text().splitlines()[0])
                with sync_playwright() as playwright:
                    browser = playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
                    page = browser.contexts[0].new_page()
                    page.set_content("<title>synthetic</title><button>ok</button>")
                    self.assertEqual(page.title(), "synthetic")
                    self.assertEqual(page.locator("button").inner_text(), "ok")
                    page.close()
                    browser.close()
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=10)


if __name__ == "__main__":
    unittest.main()

"""Dedicated Chrome profile over Playwright's local debugging pipe."""
import os
import hashlib
from pathlib import Path

import playwright
from playwright.sync_api import sync_playwright

_NODE_SHA256 = "14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623"


def _pin_driver():
    node = Path(playwright.__file__).parent / "driver" / "node.exe"
    if hashlib.sha256(node.read_bytes()).hexdigest() != _NODE_SHA256:
        raise RuntimeError("浏览器控制组件完整性校验失败")
    os.environ["PLAYWRIGHT_NODEJS_PATH"] = str(node)


def _reject_reparse(path):
    path = Path(os.path.abspath(path))
    for part in (path, *path.parents):
        if part.is_symlink() or (part.exists() and getattr(part.lstat(), "st_file_attributes", 0) & 0x400):
            raise ValueError("browser profile path cannot contain a reparse point")
    return path


class BrowserControl:
    def __init__(self, data_dir, chrome=None, headless=False, verify_data=None):
        base = _reject_reparse(data_dir)
        default = (Path(os.environ.get("LOCALAPPDATA", "")) / "Google/Chrome/User Data").resolve()
        resolved = base.resolve()
        if resolved == default or default in resolved.parents or resolved in default.parents:
            raise ValueError("browser profile must be separate from the user's Chrome profile")
        self.profile = _reject_reparse(base / "browser-profile")
        self.chrome = Path(chrome) if chrome else Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")) / "Google/Chrome/Application/chrome.exe"
        self.headless = headless
        self.verify_data = verify_data
        self.playwright = None
        self.context = None

    def start(self, timeout=15):
        if self.playwright is not None:
            raise RuntimeError("browser already started")
        if not self.chrome.is_file():
            raise FileNotFoundError("Chrome is not installed")
        if self.verify_data is not None:
            self.verify_data()
        _reject_reparse(self.profile)
        self.profile.mkdir(parents=True, exist_ok=True)
        _reject_reparse(self.profile)
        _pin_driver()
        self.playwright = sync_playwright().start()
        try:
            # Playwright's persistent launch uses the CDP pipe; no TCP debug port.
            self.context = self.playwright.chromium.launch_persistent_context(
                str(self.profile), executable_path=str(self.chrome), headless=self.headless,
                timeout=timeout * 1000, args=["--no-first-run"])
            return self.context
        except BaseException:
            self.close()
            raise

    def close(self):
        try:
            if self.context is not None:
                self.context.close()
        finally:
            self.context = None
            if self.playwright is not None:
                self.playwright.stop()
                self.playwright = None

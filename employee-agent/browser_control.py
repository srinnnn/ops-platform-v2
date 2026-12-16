"""Dedicated Chrome profile over Playwright's local debugging pipe."""
import os
import hashlib
from pathlib import Path

_NODE_SHA256 = "14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623"


def _pin_driver():
    import playwright

    node = Path(playwright.__file__).parent / "driver" / "node.exe"
    if not node.exists() and node.with_suffix('.exe.xz').is_file():
        import lzma
        created = False
        try:
            total = 0
            with lzma.open(node.with_suffix('.exe.xz'), 'rb') as source, node.open('xb') as target:
                created = True
                while block := source.read(1024 * 1024):
                    total += len(block)
                    if total > 99_791_176:
                        raise RuntimeError('浏览器控制组件大小无效')
                    target.write(block)
            with node.open('rb') as source:
                if hashlib.file_digest(source, 'sha256').hexdigest() != _NODE_SHA256:
                    raise RuntimeError('浏览器控制组件完整性校验失败')
        except BaseException:
            if created:
                node.unlink()
            raise
    with node.open('rb') as source:
        actual = hashlib.file_digest(source, 'sha256').hexdigest()
    if actual != _NODE_SHA256:
        raise RuntimeError("浏览器控制组件完整性校验失败")
    os.environ["PLAYWRIGHT_NODEJS_PATH"] = str(node)


def _reject_reparse(path):
    path = Path(os.path.abspath(path))
    for part in (path, *path.parents):
        if part.is_symlink() or (part.exists() and getattr(part.lstat(), "st_file_attributes", 0) & 0x400):
            raise ValueError("browser profile path cannot contain a reparse point")
    return path


class BrowserControl:
    def __init__(self, data_dir, chrome=None, headless=False, verify_data=None, collectors=None, *, managed_extension=False):
        base = _reject_reparse(data_dir)
        default = (Path(os.environ.get("LOCALAPPDATA", "")) / "Google/Chrome/User Data").resolve()
        resolved = base.resolve()
        if resolved == default or default in resolved.parents or resolved in default.parents:
            raise ValueError("browser profile must be separate from the user's Chrome profile")
        self.profile = _reject_reparse(base / "browser-profile")
        self.chrome = Path(chrome) if chrome else Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")) / "Google/Chrome/Application/chrome.exe"
        self.headless = headless
        self.verify_data = verify_data
        self._stop_unconfirmed = False
        self.collectors = collectors or {}
        self.extension_support = managed_extension or bool(self.collectors)
        self.playwright = None
        self.context = None

    def start(self, timeout=15, *, extension_load_ms=None):
        if self._stop_unconfirmed:
            raise RuntimeError('COLLECTOR_BROWSER_STOP_UNCONFIRMED')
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
        from playwright.sync_api import sync_playwright

        self.playwright = sync_playwright().start()
        try:
            # Playwright's persistent launch uses the CDP pipe; no TCP debug port.
            self.context = self.playwright.chromium.launch_persistent_context(
                str(self.profile), executable_path=str(self.chrome), headless=self.headless,
                timeout=timeout * 1000, args=["--no-first-run"] + (["--enable-unsafe-extension-debugging"] if self.extension_support else []),
                **({'ignore_default_args':['--disable-extensions']} if self.extension_support else {}))
            if self.collectors:
                session = self.context.browser.new_browser_cdp_session()
                try:
                    for extension_id, directory in self.collectors.items():
                        directory = _reject_reparse(directory)
                        reply = session.send('Extensions.loadUnpacked', {'path': str(directory)})
                        if reply.get('id') != extension_id:
                            raise RuntimeError('采集扩展身份不一致')
                        page = self.context.new_page()
                        try:
                            page.goto('chrome-extension://' + extension_id + '/collector.html', wait_until='load',
                                      **({'timeout': extension_load_ms} if extension_load_ms is not None else {}))
                            page.locator('#status').filter(has_text='请从中台').wait_for(timeout=5000)
                        finally:
                            page.close()
                finally:
                    session.detach()
            return self.context
        except BaseException:
            self.close()
            raise

    def close(self):
        if self._stop_unconfirmed:
            raise RuntimeError('COLLECTOR_BROWSER_STOP_UNCONFIRMED')
        self._stop_unconfirmed = True
        try:
            if self.context is not None:
                self.context.close()
        finally:
            self.context = None
            if self.playwright is not None:
                self.playwright.stop()
                self.playwright = None
        self._stop_unconfirmed = False

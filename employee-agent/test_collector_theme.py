"""Check the actual packaged pages offline, without opening a merchant site."""
from pathlib import Path
import re
import unittest
from urllib.parse import urlsplit

import build


class CollectorThemeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.assets = build.p4_assets()
        cls.tools = {k.split('/')[1] for k in cls.assets if k.endswith('/collector.html')}

    def test_all_collectors_package_the_workspace_theme(self):
        self.assertTrue({'rapido', 'columbia', 'rituals'} <= self.tools)
        root = Path(__file__).resolve().parents[1]
        css = (root / 'functions/delivery/p4/collector-extension/app.css').read_bytes()
        portal = (root / 'frontend/frontend/src/layout/digital-workspace.css').read_text(encoding='utf-8')
        tokens = re.compile(r'(--dw-[\w-]+):\s*([^;]+);')
        workspace = dict(tokens.findall(portal.split('}', 1)[0]))
        shared = dict(tokens.findall(css.decode()))
        for token in ('--dw-link', '--dw-bg', '--dw-ink', '--dw-blue', '--dw-white'):
            self.assertEqual(workspace[token], shared[token], token)
        for tool in self.tools:
            prefix = f'collectors/{tool}/'
            self.assertEqual(self.assets[prefix+'app.css'], css, tool)
            self.assertIn(b'href="app.css"', self.assets[prefix+'collector.html'], tool)

    def check_browser(self, browser, width, scheme, screenshots=None):
        with browser.new_context(viewport={'width':width, 'height':760}, color_scheme=scheme,
                                 locale='zh-CN') as context:
            def serve(route):
                url = urlsplit(route.request.url)
                content = self.assets.get('collectors'+url.path)
                if url.hostname != 'collector.invalid' or content is None:
                    route.abort()
                    return
                mime = {'.css':'text/css', '.html':'text/html'}.get(Path(url.path).suffix, 'text/javascript')
                route.fulfill(body=content, content_type=mime+'; charset=utf-8')
            context.route('**/*', serve)
            context.add_init_script("""
                const tool = location.pathname.split('/')[1];
                window.chrome ??= {};
                chrome.runtime = {sendNativeMessage: (_,message,cb) => cb({ok:true,result:{
                  task_id:message.task_id, execution_id:'test', tool, standard_sha256:'a'.repeat(64),
                  operation:tool==='rapido'?'price':'web'}})};
                chrome.tabs = {query:async()=>[{id:1,title:'微盟 · 测试店铺'}]};
            """)
            page = context.new_page()
            errors = []
            page.on('pageerror', lambda e: errors.append(str(e)))
            for tool in sorted(self.tools):
                url = f'https://collector.invalid/{tool}/collector.html'
                interactive = tool in ('rapido', 'columbia')
                page.goto(url + ('?p4_task=test' if interactive else ''))
                self.assertFalse(errors, errors)
                self.assertIn('员工工作站', page.title())
                self.assertTrue(page.locator('#status').inner_text())
                self.assertEqual(page.evaluate('getComputedStyle(document.documentElement).backgroundColor'),
                                 'rgb(247, 248, 250)')
                if interactive:
                    action = page.locator('#run')
                    self.assertTrue(action.is_visible(), page.locator('#status').inner_text())
                    self.assertEqual(action.evaluate('el=>getComputedStyle(el).backgroundColor'), 'rgb(36, 95, 204)')
                self.assertTrue(page.evaluate('document.documentElement.scrollWidth <= innerWidth'), tool)
                if screenshots:
                    page.screenshot(path=screenshots/f'{tool}-{width}.png', full_page=True)
                if interactive:
                    page.goto(url)
                    self.assertFalse(page.locator('#run').is_visible())
                    self.assertIn('中台', page.locator('#status').inner_text())
            self.assertFalse(errors, errors)

    def test_chrome(self):
        try:
            from playwright.sync_api import sync_playwright
        except ImportError:
            self.skipTest('Requires the employee browser dependencies')
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel='chrome', headless=True)
            try:
                for width in (1220, 390):
                    for scheme in ('light', 'dark'):
                        self.check_browser(browser, width, scheme)
            finally:
                browser.close()

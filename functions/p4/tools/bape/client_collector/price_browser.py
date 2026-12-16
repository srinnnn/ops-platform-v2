"""原导出器所需身份/筛选操作；浏览器由现有员工客户端持有。"""
import re
from urllib.parse import urlsplit
from .domain import GenerationError
from .browser_session import exclusive_process_lock
HOST='https://weisas-admin.baozun.com'
PRICE_URL=HOST+'/newframe/#/commodity/price'

def validate_price_store_identity(title: str,header: str,store_name: str):
    if title!=f'{store_name}-智慧商城' or not re.search(r'(^|\s)'+re.escape(store_name)+r'\s+智慧商城(\s|$)',header):
        raise GenerationError('PRICE_STORE_IDENTITY_NOT_VERIFIED')

class CollectorBackend:
    def __init__(self, runtime, store_name, verify_private_root, browser_factory=None):
        self.runtime, self.store_name, self.brand_code = runtime, store_name, 'BAPE'
        self.verify_private_root, self.browser_factory = verify_private_root, browser_factory
        self.context = self.page = self._pw = self._lock = self.control = None
        self.close_failed = False
        self._catalog_export_attempts = set()
        self._catalog_export_bindings = {}

    def connect(self):
        if self.control is not None:
            return
        self.verify_private_root()
        self._lock = exclusive_process_lock(self.runtime / 'profile.lock')
        self._lock.__enter__()
        try:
            if self.browser_factory is None:
                from browser_control import BrowserControl
                factory = BrowserControl
            else:
                factory = self.browser_factory
            self.control = factory(self.runtime, verify_data=self.verify_private_root)
            self.context = self.control.start()
            self._pw = self.control.playwright
            self.page = self.context.pages[0] if self.context.pages else self.context.new_page()
            try:
                self.page.goto(HOST, wait_until='domcontentloaded', timeout=30000)
            except Exception as exc:
                if self.page.is_closed():
                    raise GenerationError('PRICE_BROWSER_CLOSED') from exc
                from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
                if isinstance(exc, PlaywrightTimeoutError):
                    raise GenerationError('PAGE_TIMEOUT') from exc
                raise
        except BaseException:
            self.close()
            raise

    def close(self):
        # A failed close leaves ownership fields set and cannot produce a receipt.
        if self.close_failed:
            raise GenerationError("PRICE_BROWSER_STOP_UNCONFIRMED")
        try:
            if self.control is not None:
                self.control.close()
            if self._lock is not None:
                self._lock.__exit__(None, None, None)
        except BaseException:
            self.close_failed = True
            raise
        self.control = self.context = self.page = self._pw = self._lock = None

    def prepare_catalog_export(self, ident, directory):
        from .catalog_export_browser import CatalogExportBrowser
        return CatalogExportBrowser(self).prepare(ident, directory)

    def submit_catalog_export(self, intent):
        from .catalog_export_browser import CatalogExportBrowser
        return CatalogExportBrowser(self).submit(intent)

    def poll_catalog_export(self, intent, platform_ids):
        from .catalog_export_browser import CatalogExportBrowser
        return CatalogExportBrowser(self).poll(intent, platform_ids)

    def download_catalog_export(self, intent, part, directory):
        from .catalog_export_browser import CatalogExportBrowser
        return CatalogExportBrowser(self).download(intent, part, directory)

    def require_store(self):
        if self.page is None or self.page.is_closed():
            raise GenerationError('PRICE_BROWSER_CLOSED')
        # 在同一文档读取登录提示和店铺，避免跳转时混用前后两页的身份。
        try:
            snapshot = self.page.evaluate(r'''() => {
                const headers = document.querySelectorAll('header');
                const login = /(?:^|\s)(?:欢迎登录|安全验证)(?:\s|$)/.test(document.body?.innerText || '')
                    || !!document.querySelector('input[type="password"]')?.getClientRects().length;
                return {url: location.href, login, title: document.title,
                        count: headers.length, header: headers[0]?.innerText || ''};
            }''')
        except Exception as exc:
            if self.page.is_closed():
                raise GenerationError('PRICE_BROWSER_CLOSED') from exc
            if 'Execution context was destroyed' in str(exc):
                raise GenerationError('PRICE_STORE_LOADING') from exc
            raise
        url = urlsplit(snapshot['url'])
        if url.scheme != 'https' or url.hostname != 'weisas-admin.baozun.com':
            raise GenerationError('PRICE_BROWSER_TARGET_MISMATCH')
        if '/user/login' in snapshot['url'] or snapshot['login']:
            raise GenerationError('WAITING_FOR_OPERATOR_LOGIN')
        if snapshot['count'] > 1:
            raise GenerationError('PRICE_STORE_IDENTITY_NOT_VERIFIED')
        if not snapshot['title'].endswith('-智慧商城') or '智慧商城' not in snapshot['header']:
            raise GenerationError('PRICE_STORE_LOADING')
        validate_price_store_identity(snapshot['title'], snapshot['header'], self.store_name)

    def _settle(self):
        self.page.locator('.ant-spin-spinning').first.wait_for(state='hidden',timeout=30000)
        self.page.evaluate('() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')

    def _reset_price_filters(self):
        self.page.get_by_role('button',name='重 置',exact=True).click()
        self._settle()
        snapshot=self.page.evaluate('''() => {
            const form=document.querySelector('main form');
            const selected=id => [...(form?.querySelector('#'+id)?.closest('.ant-form-item')
                ?.querySelectorAll('.ant-select-selection-item') || [])].map(e=>e.innerText.trim());
            return {inputs:Object.fromEntries([...(form?.querySelectorAll('input') || [])].map(e=>[e.id,e.value])),
                    sku_status_selected:selected('skuStatus'),price_type_selected:selected('type')};
        }''')
        expected={name:'' for name in ('skuCode','skuId','skuStatus','itemCode','itemId','itemName','type')}
        if (snapshot.get('inputs')!=expected or snapshot.get('sku_status_selected')!=[]
                or snapshot.get('price_type_selected')!=['全部']):
            raise GenerationError('PRICE_QUERY_FILTERS_NOT_RESET')

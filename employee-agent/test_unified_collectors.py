"""One employee connection, separate enrollments, no standalone user interaction."""
import hashlib
from pathlib import Path
import sys
from unittest.mock import patch

import pytest

import build
import sit_device_client


def test_unified_poll_scopes_do_not_share_enrollments(monkeypatch):
    apps = [
        ('f394db42f21dc0b14546113c6bad3224','p4-biore-review','biore-official'),
        ('a'*32,'p4-aape-price-verification','900001'),
        ('c'*32,'p4-nespresso-price-review','900002'),
    ]
    for (brand, _, shop), name in zip(apps[1:], ('AAPE', 'NESPRESSO')):
        monkeypatch.setenv(f'OPS_P4_{name}_BRAND_ID', brand)
        monkeypatch.setenv(f'OPS_P4_{name}_SHOP_ID', shop)
    digests = [hashlib.sha256('\0'.join(item).encode()).hexdigest() for item in apps]
    with patch.dict(sys.modules, {}), patch('p4_components.verify_pickup_configuration') as verify:
        sys.modules.pop('review_link', None)
        assert sit_device_client._pilot_capability() == {'pilot_scopes': digests}
        assert [c.args[0] for c in verify.call_args_list] == [app for _,app,_ in apps]
        verify.side_effect = [None, ValueError(), None]
        assert sit_device_client._pilot_capability() == {'pilot_scopes': [digests[0], digests[2]]}
        verify.side_effect = ValueError()
        assert sit_device_client._pilot_capability() == {}


def test_nespresso_background_collection_only_opens_merchant(tmp_path, monkeypatch):
    from browser_control import BrowserControl
    monkeypatch.syspath_prepend(str(build.ROOT.parent/'functions'))
    from p4.nespresso_device import browse

    for name, raw in build.p4_assets().items():
        if name.startswith('collectors/nespresso/'):
            destination = tmp_path/name
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(raw)

    browser = BrowserControl(tmp_path/'private', headless=True, managed_extension=True)
    if not browser.chrome.is_file():
        pytest.skip("Installed employee Chrome is required")
    from playwright.sync_api import BrowserType
    start_context = BrowserType.launch_persistent_context
    def isolated_context(self, *args, **kwargs):
        kwargs['args'] += ['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']
        return start_context(self, *args, **kwargs)
    monkeypatch.setattr(BrowserType, 'launch_persistent_context', isolated_context)
    launch = browser.start
    observed = []
    requests = []
    def offline_start():
        context = launch()
        def fixture(route):
            if route.request.url == 'https://work.taobao.com/':
                requests.append(route.request.url)
                return route.fulfill(content_type='text/html', body='<header data-shop-id="900002">Other shop</header>')
            return route.abort()
        context.route('https://**/*', fixture)
        context.route('http://**/*', lambda route:route.abort())
        context.on("page", lambda page: observed.append(page.url))
        return context
    monkeypatch.setattr(browser, "start", offline_start)
    plan = dict(statuses=['活动中'], start_date='2026-12-01', end_date='2026-12-02', shop_id='900001')
    checks = []
    def verify():
        checks.append(True)
        if len(checks) > 8:
            pytest.fail('Merchant mismatch did not stop the worker')
    with pytest.raises(ValueError, match='NESPRESSO_CAPTURE_INCOMPLETE'):
        browse(browser, tmp_path/'collectors', plan, verify)
    assert len(observed) == 1 and not observed[0].startswith('chrome-extension://')
    assert requests == ['https://work.taobao.com/']
    assert browser.context is None


def test_failed_close_cannot_be_confirmed_by_second_close(tmp_path):
    from browser_control import BrowserControl
    from unittest.mock import Mock
    browser = BrowserControl(tmp_path)
    browser.context = Mock()
    browser.context.close.side_effect = RuntimeError('interrupted')
    with pytest.raises(RuntimeError, match='interrupted'):
        browser.close()
    with pytest.raises(RuntimeError, match='STOP_UNCONFIRMED'):
        browser.close()
    with pytest.raises(RuntimeError, match='STOP_UNCONFIRMED'):
        browser.start()

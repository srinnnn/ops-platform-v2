"""Actual PAGE collector against a synthetic read-only pagination surface."""
import sys
from copy import deepcopy
from io import BytesIO
from pathlib import Path
from time import monotonic, sleep
from threading import Event

import pytest
from playwright.sync_api import Error as PlaywrightError
from fastapi.testclient import TestClient
from openpyxl import Workbook

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools' / 'anf'))
from anf.domain import CollectionError, store_for_brand
from anf.pioneer import PioneerBrowser
from anf.app import create_review_app
from anf.service import Settings


class Control:
    def __init__(self, browser, kind):
        self.browser, self.kind = browser, kind

    def click(self):
        b = self.browser
        if self.kind == 'preview':
            b.previews += 1
            b.current = 1
        elif self.kind == 'next':
            if b.fault != 'stuck' or b.previews == 1:
                b.current += 1
        elif self.kind == 'close':
            b.closed = True

    def get_attribute(self, name):
        assert self.kind == 'next' and name == 'class'
        b = self.browser
        if b.previews > 1 and b.fault == 'early_end':
            return 'ant-pagination-disabled'
        if b.previews > 1 and b.fault == 'extra_next':
            return ''
        return 'ant-pagination-disabled' if b.current == len(b.visible_pages) else ''


class Page:
    def __init__(self, browser):
        self.browser = browser

    def get_by_role(self, role, **kwargs):
        if role == 'dialog':
            return self
        assert role == 'button' and kwargs['exact'] is True
        return Control(self.browser, {'预览筛选结果': 'preview', '关 闭': 'close'}[kwargs['name']])

    def locator(self, selector):
        assert selector == '.ant-pagination-next'
        return Control(self.browser, 'next')


class PageBrowser(PioneerBrowser):
    def __init__(self, brand, original, final=None, *, fault=None, declared_total=None):
        # No browser, profile, merchant, HTTP or credentials are opened.
        self.original = deepcopy(original)
        self.final = deepcopy(original if final is None else final)
        self.fault, self.declared_total = fault, declared_total
        self.previews, self.current, self.closed = 0, 1, False
        self.snapshots, self.page_sizes = [], []
        self.evidence, self.product_progress = [], {}
        self.stopping = Event()
        self.store = store_for_brand(brand)
        self.page = Page(self)

    @property
    def visible_pages(self):
        return self.final if self.previews > 1 else self.original

    def _open_product_scope(self, activity_id):
        assert activity_id == 'P123'
        return 'synthetic-activity', self.page

    def _set_page_size(self, page, root):
        assert page is self.page and root == '[role="dialog"]'
        self.page_sizes.append(self.previews)

    def _snapshot(self, page, root, expected_page=1, previous=None):
        assert page is self.page and root == '[role="dialog"]'
        self.snapshots.append((self.previews, expected_page))
        if self.current != expected_page:
            raise CollectionError('分页等待超时：页号没有切换')
        if self.previews > 1 and expected_page == len(self.final):
            if self.fault == 'timeout':
                raise CollectionError('分页等待超时：合成尾页超时')
            if self.fault == 'browser_error':
                raise PlaywrightError('synthetic browser unavailable')
        rows = [['SPU编码: ' + code] if code is not None else ['缺少商品编码']
                for code in self.visible_pages[expected_page - 1]]
        if previous is not None and rows == previous:
            raise CollectionError('分页等待超时：页面记录没有切换')
        headers = ['商品信息', '商品名称', '销售价', '上下架状态']
        if self.previews > 1 and self.fault == 'tail_headers' and expected_page == len(self.final):
            headers = ['不可信字段']
        total = sum(map(len, self.visible_pages)) if self.declared_total is None else self.declared_total
        return {'page': self.current, 'headers': headers, 'total': total, 'rows': rows}

    def products_evidence(self):
        return next(row for row in self.evidence if row['kind'] == 'products')


@pytest.mark.parametrize('brand', ['ANF', 'HCO'])
@pytest.mark.parametrize('pages', [[[]], [['0001']], [['A', 'B'], ['C']], [['A', 'B'], ['C', 'D'], ['E']]])
def test_page_collection_rechecks_actual_first_and_tail_without_duplicating_collected_pages(brand, pages):
    browser = PageBrowser(brand, pages)
    captured = []
    _, codes = browser.collect_products('P123', product_source='PAGE', on_page=captured.append)
    assert codes == [code for page in pages for code in page]
    assert len(captured) == len(pages)
    assert all(row.store == store_for_brand(brand) and row.source == 'PAGE' for row in captured)
    assert browser.page_sizes == [1, 2]
    assert (2, 1) in browser.snapshots and (2, len(pages)) in browser.snapshots
    assert browser.products_evidence()['status'] == 'COMPLETE'
    assert browser.products_evidence()['end_check'] == 'PASS'
    assert browser.closed


@pytest.mark.parametrize('brand', ['ANF', 'HCO'])
def test_same_total_and_same_first_page_cannot_hide_changed_tail(brand):
    browser = PageBrowser(brand, [['A', 'B'], ['C']], [['A', 'B'], ['D']])
    captured = []
    with pytest.raises(CollectionError, match='末页'):
        browser.collect_products('P123', product_source='PAGE', on_page=captured.append)
    assert [row.codes for row in captured] == [('A', 'B'), ('C',)]
    assert (2, 2) in browser.snapshots
    assert browser.products_evidence()['status'] == 'UNKNOWN'
    assert browser.products_evidence()['end_check'] == 'UNKNOWN'
    assert not browser.closed


@pytest.mark.parametrize('fault', ['early_end', 'extra_next', 'stuck', 'timeout', 'browser_error', 'tail_headers'])
def test_end_check_pagination_or_browser_failure_is_unknown(fault):
    browser = PageBrowser('ANF', [['A', 'B'], ['C']], fault=fault)
    with pytest.raises((CollectionError, PlaywrightError)):
        browser.collect_products('P123', product_source='PAGE')
    assert browser.products_evidence()['status'] == 'UNKNOWN'
    assert browser.products_evidence()['end_check'] == 'UNKNOWN'


@pytest.mark.parametrize('final', [[['A']], [['A', 'B'], ['C', 'D']], [['A', 'B'], [None]], [['A'], ['B'], ['C']]])
def test_end_check_rejects_count_size_and_code_changes(final):
    browser = PageBrowser('HCO', [['A', 'B'], ['C']], final)
    with pytest.raises(CollectionError):
        browser.collect_products('P123', product_source='PAGE')
    assert browser.products_evidence()['status'] == 'UNKNOWN'
    assert browser.products_evidence()['end_check'] == 'UNKNOWN'


def test_initial_incomplete_pagination_still_cannot_return_a_complete_result():
    browser = PageBrowser('ANF', [['A', 'B']], declared_total=3)
    with pytest.raises(CollectionError, match='分页未全部完成'):
        browser.collect_products('P123', product_source='PAGE')
    assert browser.products_evidence()['status'] != 'COMPLETE'
    assert browser.products_evidence()['end_check'] != 'PASS'


@pytest.mark.parametrize('brand', ['ANF', 'HCO'])
def test_tail_change_after_all_page_callbacks_keeps_real_service_product_result_unknown(tmp_path, brand):
    class ServiceBrowser(PageBrowser):
        def __init__(self, profile):
            super().__init__(brand, [['A', 'B'], ['C']], [['A', 'B'], ['D']])

        def begin(self, *args):
            pass

        def set_brand(self, selected):
            assert selected == brand
            self.store = store_for_brand(selected)

        def collect_activities(self, *args):
            return []

        def close(self):
            self.closed = True

    settings = Settings(tmp_path/'data', tmp_path/'profile', tmp_path/'reviews')
    app = create_review_app(settings, ServiceBrowser)
    with TestClient(app) as client:
        book = Workbook()
        book.active.title = 'scope'
        book.active.append(['Brand', 'Price Flag', '商品编号'])
        for code in ('A', 'B', 'C'):
            book.active.append([brand, 'RL', code])
        content = BytesIO(); book.save(content)
        response = client.post('/api/workbooks', files={'file': ('synthetic.xlsx', content.getvalue())})
        assert response.status_code == 200
        started = client.post('/api/reviews', json={'workbook_id': response.json()['workbook_id'],
            'sheets': ['scope'], 'brand': brand, 'activity_id': 'P123', 'product_source': 'PAGE'})
        assert started.status_code == 202
        review_id = started.json()['review_id']
        deadline = monotonic()+5
        while monotonic() < deadline:
            result = client.get('/api/reviews/'+review_id).json()
            if result['collection']['finished_at'] is not None:
                break
            sleep(.01)
        assert result['product_check']['status'] == 'UNKNOWN'
        assert result['collection']['state'] == 'INCOMPLETE'
        assert result['collection']['products'] == {'records': 3, 'total': 3, 'pages': 2, 'complete': False}
        assert result['collection']['error_code'] == 'INCOMPLETE_SOURCE'
        assert app.state.service.browser.products_evidence()['status'] == 'UNKNOWN'

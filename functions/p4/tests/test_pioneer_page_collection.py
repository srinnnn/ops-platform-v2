"""Actual PAGE collector against a synthetic read-only pagination surface."""
import sys
from copy import deepcopy
from io import BytesIO
from pathlib import Path
from time import monotonic, perf_counter, sleep
from types import SimpleNamespace
from threading import Event

import pytest
from playwright.sync_api import Error as PlaywrightError
from fastapi.testclient import TestClient
from openpyxl import Workbook

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools' / 'anf'))
from anf.domain import CollectionError, LoginRequired, compare_products, store_for_brand
from anf.pioneer import PioneerBrowser, PRODUCT_SEARCH_URL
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
        elif self.kind == 'tail':
            b.current = len(b.visible_pages)
            b.jumps += 1
        elif self.kind == 'next':
            b.steps += 1
            if b.fault != 'stuck' or b.previews == 1:
                b.current += 1
        elif self.kind == 'close':
            b.closed = True

    def count(self):
        return int(self.browser.has_tail)

    def is_visible(self):
        return True

    def inner_text(self):
        return str(len(self.browser.visible_pages))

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
        selector = selector.removeprefix('.ant-pagination:visible ')
        if selector == f'.ant-pagination-item-{len(self.browser.original)}':
            return Control(self.browser, 'tail')
        assert selector == '.ant-pagination-next'
        return Control(self.browser, 'next')


class PageBrowser(PioneerBrowser):
    def __init__(self, brand, original, final=None, *, fault=None, declared_total=None):
        # No browser, profile, merchant, HTTP or credentials are opened.
        self.original = deepcopy(original)
        self.final = deepcopy(original if final is None else final)
        self.fault, self.declared_total = fault, declared_total
        self.previews, self.current, self.closed = 0, 1, False
        self.has_tail, self.steps, self.jumps = False, 0, 0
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
        if self.previews > 1 and self.fault == 'crash26' and expected_page == 26:
            raise PlaywrightError('synthetic page closed')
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


class QueryBrowser(PioneerBrowser):
    """Real query validation and requests with a synthetic preview and transport."""

    def __init__(self, codes, *, fault=None):
        super().__init__(Path('unused'))
        self.set_brand('HCO')
        self.codes, self.fault = codes, fault
        self.offsets, self.previews = [], 0
        self.page = Page(self)
        self.page.context = SimpleNamespace(request=self)
        self.closed = False

    def _open_product_scope(self, activity_id):
        return 'synthetic-activity', self.page

    def _assert_store(self, page):
        assert page is self.page

    def _snapshot(self, page, root):
        rows = [['SPU编码: ' + code] for code in self.codes[:100]]
        if self.fault == 'changed_dom':
            rows[0] = ['SPU编码: changed']
        return {'rows': rows, 'total': len(self.codes)}

    def data(self, offset):
        items = self.codes[offset:offset+100]
        if self.previews == 2 and self.fault == 'changed_tail' and offset:
            items[-1] = 'changed'
        return {'success': True, 'code': '0', 'data': {
            'count': len(self.codes), 'results': [{'spuCode': code} for code in items]}}

    def _preview_product_query(self, page, size=None):
        self.previews += 1
        payload = {'needTotalElements': True, 'offset': 0, 'size': 100, 'businessCode': 'PC',
                   'lang': 'ZH_CN', 'tenantCode': 'ANF', 'keyWordWhiteList': ['title', 'subTitle'],
                   'phraseQuery': True, 'storeCode': ['HCO0S01'], 'salesOrgCode': [], 'conditionRoot': {'type': 'example'}}
        if self.fault == 'changed_scope' and self.previews == 2:
            payload['conditionRoot']['type'] = 'other'
        return self._read_preview_query(SimpleNamespace(
            request=SimpleNamespace(post_data_json=payload), status=200, json=lambda: self.data(0)))

    def post(self, url, data, **kwargs):
        assert url == PRODUCT_SEARCH_URL
        assert data['returnFields'] == ['spuCode'] and data['size'] == 100
        assert data['conditionRoot'] == {'type': 'example'} and data['storeCode'] == ['HCO0S01']
        offset = data['offset']
        self.offsets.append(offset)
        status = 503 if offset == 0 or self.fault == 'unavailable' else 401 if self.fault == 'login' else 200
        return SimpleNamespace(status=status, json=lambda: self.data(offset), dispose=lambda: None)


def test_large_batch_same_snapshot_and_differences_with_direct_tail_and_preview_reuse():
    codes = [f'item{i}' for i in range(8137)]
    pages = [codes[i:i+100] for i in range(0, len(codes), 100)]
    sequential = PageBrowser('HCO', pages)
    jump = PageBrowser('HCO', pages)
    jump.has_tail = True
    query = QueryBrowser(codes)
    expected = codes[:133] + [f'missing{i}' for i in range(4)]
    reference = compare_products('scope', expected, codes)
    assert len(reference['missing_in_activity']) == 4 and reference['backend_duplicate_count'] == 0
    for browser, source in [(sequential, 'PAGE'), (jump, 'PAGE'), (query, 'DATA_QUERY')]:
        snapshots, messages = [], []
        start = perf_counter()
        _, actual = browser.collect_products('P123', messages.append, source,
                                             lambda item: snapshots.append((item, perf_counter())))
        end = perf_counter()
        assert actual == codes and compare_products('scope', expected, actual) == reference
        assert [list(item.codes) for item, _ in snapshots] == pages
        assert '正在复核' in messages[-1]
        print(source, 'steps', getattr(browser, 'steps', 0), 'jumps', getattr(browser, 'jumps', 0),
              'previews', browser.previews, 'queries', len(getattr(browser, 'offsets', [])),
              'read_ms', round((snapshots[-1][1]-start)*1000, 2), 'verify_ms', round((end-snapshots[-1][1])*1000, 2))
    assert (sequential.steps, sequential.jumps) == (162, 0)
    assert (jump.steps, jump.jumps) == (81, 1)
    assert query.offsets == list(range(100, 8137, 100)) + [8100]
    assert query.previews == 2 and query.closed


@pytest.mark.parametrize('fault', ['crash26', 'changed_tail', 'extra_next'])
def test_large_batch_interruption_or_changed_jump_target_never_completes(fault):
    pages = [[f'code{i}'] for i in range(82)]
    browser = PageBrowser('HCO', pages, fault=fault)
    browser.has_tail = fault != 'crash26'
    if fault == 'changed_tail':
        browser.final[-1] = ['other']
    captured = []
    with pytest.raises((CollectionError, PlaywrightError)):
        browser.collect_products('P123', product_source='PAGE', on_page=captured.append)
    assert len(captured) == 82
    assert browser.products_evidence()['end_check'] == 'UNKNOWN'


@pytest.mark.parametrize('fault', ['changed_dom', 'changed_tail', 'changed_scope', 'login', 'unavailable'])
def test_query_failure_preserves_only_checked_pages(fault, monkeypatch):
    browser = QueryBrowser([f'code{i}' for i in range(101)], fault=fault)
    monkeypatch.setattr(browser.stopping, 'wait', lambda seconds: False)
    captured = []
    with pytest.raises(LoginRequired if fault == 'login' else CollectionError):
        browser.collect_products('P123', on_page=captured.append)
    assert not browser.closed and 0 not in browser.offsets
    if fault == 'changed_dom':
        assert not captured and not browser.offsets
    elif fault in ('changed_tail', 'changed_scope'):
        assert len(captured) == 2 and browser.evidence[-1]['end_check'] == 'UNKNOWN'
    elif fault == 'unavailable':
        assert len(captured) == 1 and browser.offsets == [100]*3
        assert browser.evidence[-1]['attempt'] == 3 and browser.evidence[-1]['status'] == 503
    else:
        assert len(captured) == 1 and browser.offsets == [100]


@pytest.fixture(scope='module')
def offline_browser():
    from playwright.sync_api import sync_playwright
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel='chrome', headless=True)
        yield browser
        browser.close()


@pytest.fixture
def offline(offline_browser, tmp_path, monkeypatch):
    context = offline_browser.new_context(offline=True)
    context.route('**/*', lambda route: route.abort())
    page = context.new_page()
    page.set_default_timeout(3000)
    collector = PioneerBrowser(tmp_path)

    def local_only(page):
        assert page.url == 'about:blank'

    monkeypatch.setattr(collector, '_allowed', local_only)
    monkeypatch.setattr(collector, '_navigate_list', lambda: page)
    page.set_content(f'<div class="unex-org-select"><span class="ant-select-selection-selected-value">{collector.store}</span></div>')
    yield collector, page
    context.close()


def test_promotion_rows_then_total_and_stale_total_after_search(offline):
    browser, page = offline
    page.evaluate("""store => {
        document.body.insertAdjacentHTML('beforeend', '<main><form><div class="ant-form-item"><span>促销ID：</span><input></div>' +
            '<button type="button" id="search">查 询</button></form><table>' +
            '<tr><th>促销ID</th><th>状态</th><th>开始时间</th><th>结束时间</th><th>促销名称</th><th>促销类型</th><th>商品范围</th><th>操作</th></tr>' +
            '<tbody id="data">' + '<tr class="ant-table-row"><td>initial</td></tr>'.repeat(10) + '</tbody></table>' +
            '<div hidden class="ant-pagination">共 0 条</div><div class="ant-pagination"><span id="total">共 0 条</span><span class="ant-pagination-item-active">2</span></div></main>');
        const total = document.querySelector('#total');
        document.querySelector('#search').onclick = () => {
          window.initialTotal = total.innerText;
          document.querySelector('.ant-pagination-item-active').innerText='1';
          document.querySelector('#data').innerHTML = '<tr class="ant-table-row" data-row-key="P123"><td>P123</td><td>生效中</td>' +
            '<td>2026-12-01 00:00:00</td><td>2026-12-31 00:00:00</td><td>测试</td><td>测试</td><td>分类</td><td><button>查看</button></td></tr>';
          setTimeout(()=>total.innerText='共 1 条', 120);
          document.querySelector('td button').onclick=()=>document.querySelector('main').innerHTML =
              '<div>促销详情</div><div>名称：测试 优先级：1 有效日期：2026-12-01 00:00:00 - 2026-12-31 00:00:00 促销ID：P123</div>' +
              '<div>展示标签：-- 成本来源：渠道 适用店铺 店铺范围：以下指定店铺' + store + ' 可见范围</div>';
        };
        setTimeout(()=>total.innerText='共 20 条', 180);
    }""", browser.store)
    activity, _ = browser.read_activity('P123')
    assert activity.activity_id == 'P123' and page.evaluate('window.initialTotal') == '共 20 条'


def test_persistent_contradiction_retains_evidence_and_true_empty_is_distinct(offline):
    browser, page = offline
    page.evaluate("""() => document.body.insertAdjacentHTML('beforeend', '<main><div class="ant-pagination">共 0 条</div>' +
        '<table>' + '<tr class="ant-table-row"><td>old</td></tr>'.repeat(10) + '</table></main>')""")
    page.set_default_timeout(200)
    with pytest.raises(CollectionError, match='分页总数持续不符'):
        browser.read_activity('P123')
    assert browser.evidence[-1]['source_total'] == 0 and browser.evidence[-1]['row_count'] == 10
    page.evaluate("document.querySelector('table').remove()")
    assert browser._snapshot(page, 'main')['rows'] == []


def test_login_redirect_during_wait_stops_without_reading_evidence(tmp_path):
    browser = PioneerBrowser(tmp_path)
    page = SimpleNamespace(url='https://pioneer.baozun.com/marketing/promotion/list')

    def redirect(*args, **kwargs):
        page.url = 'https://account-dop.baozun.com/'

    page.wait_for_function = redirect
    with pytest.raises(LoginRequired):
        browser._snapshot(page, 'main')
    assert not browser.evidence


@pytest.mark.parametrize('switch', [False, True])
def test_real_tail_link_and_store_check(offline, monkeypatch, switch):
    browser, page = offline
    monkeypatch.setattr(browser, '_open_product_scope', lambda activity_id: ('activity', page))
    page.evaluate("""change => {
        document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><button id="preview">预览筛选结果</button>' +
          '<table><tr><th>商品信息</th><th>商品名称</th><th>销售价</th><th>上下架状态</th></tr><tbody id="data"></tbody></table>' +
          '<div class="ant-pagination">共 201 条<span class="ant-pagination-item-active">1</span>' +
          '<button class="ant-pagination-item-3">3</button><button class="ant-pagination-next">下一页</button>' +
          '<span class="ant-pagination-options-size-changer">每页100条</span></div><button>关 闭</button></div>');
        const next = document.querySelector('.ant-pagination-next');
        function render(n) {
          window.visits.push(n);
          document.querySelector('.ant-pagination-item-active').innerText = n;
          document.querySelector('#data').innerHTML = Array.from({length:n===3?1:100},(_, i) =>
            '<tr class="ant-table-row"><td>SPU编码: S'+(100*(n-1)+i)+'</td></tr>').join('');
          next.classList.toggle('ant-pagination-disabled',n===3);
          next.onclick = () => render(n+1);
        }
        window.visits=[];
        document.querySelector('#preview').onclick = () => render(1);
        document.querySelector('.ant-pagination-item-3').onclick = () => {
          if (change) document.querySelector('.ant-select-selection-selected-value').innerText='其他店铺';
          render(3);
        };
    }""", switch)
    if switch:
        with pytest.raises(CollectionError, match='店铺'):
            browser.collect_products('P123', product_source='PAGE')
        assert next(e for e in browser.evidence if e['kind'] == 'products')['end_check'] == 'UNKNOWN'
    else:
        _, actual = browser.collect_products('P123', product_source='PAGE')
        assert actual == [f'S{i}' for i in range(201)]
    assert page.evaluate('window.visits') == [1, 2, 3, 1, 3]


def test_login_resumes_in_same_tab_and_switches_store_before_waiting_for_pager(offline, monkeypatch):
    browser, page = offline
    other = store_for_brand('HCO')
    page.evaluate("""([other, store]) => {
        const selected=document.querySelector('.ant-select-selection-selected-value');
        selected.innerText=other;
        document.querySelector('.unex-org-select').insertAdjacentHTML('beforeend',
          '<button role="combobox">切换</button><button role="option">' + store + '</button>');
        document.querySelector('[role="option"]').onclick=()=>selected.innerText=store;
    }""", [other, browser.store])
    visits = []

    def goto(url, **kwargs):
        visits.append(url)
        if len(visits) == 2:
            assert page.locator('.ant-select-selection-selected-value').inner_text() == browser.store
            page.evaluate("""document.body.insertAdjacentHTML('beforeend',
                '<main><div class="ant-pagination">共 0 条</div></main>')""")

    context = SimpleNamespace(browser=None, set_default_timeout=lambda ms: None)
    tab = SimpleNamespace(context=context, url='https://account-dop.baozun.com/', is_closed=page.is_closed,
                          locator=page.locator, get_by_role=page.get_by_role, title=page.title,
                          wait_for_function=page.wait_for_function, goto=goto)
    context.pages = [tab]
    browser.context = context
    monkeypatch.setattr(browser, '_allowed', PioneerBrowser._allowed.__get__(browser))
    assert browser.connect()['status'] == 'WAITING_FOR_OPERATOR' and not visits
    tab.url = 'https://pioneer.baozun.com/'
    assert browser.connect()['status'] == 'CONNECTED' and len(visits) == 2

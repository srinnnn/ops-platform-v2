"""Run the employee's actual DOM projection on isolated synthetic merchant pages."""
from types import SimpleNamespace

import pytest
from playwright.sync_api import sync_playwright

from p4.tools.anf.anf.domain import CollectionError
from p4.tools.anf.anf.pioneer import DETAIL_JS, SNAPSHOT_JS, PioneerBrowser


@pytest.fixture(scope="module")
def page():
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="chrome", headless=True)
        context = browser.new_context(offline=True)
        context.route("**/*", lambda route: route.abort())
        page = context.new_page()
        yield page
        browser.close()


@pytest.fixture
def collector(page, tmp_path, monkeypatch):
    collector = PioneerBrowser(tmp_path)
    # These cases render only synthetic about:blank HTML. Keep the production DOM projection and pager.
    def local_only(page):
        assert page.url == "about:blank"
    monkeypatch.setattr(collector, "_allowed", local_only)
    monkeypatch.setattr(collector, "_navigate_list", lambda: page)
    monkeypatch.setattr(collector, "_set_page_size", lambda page, root: None)
    monkeypatch.setattr(collector, "close_review_control", lambda: None)
    return collector


@pytest.mark.parametrize("change_at", ["first", "second", "neither"])
def test_activity_list_drops_all_choices_if_store_changes(page, collector, change_at):
    expected_store = collector.store
    first_store = "另一店铺" if change_at == "first" else expected_store
    second_store = "另一店铺" if change_at == "second" else expected_store
    headers = ["促销ID", "状态", "开始时间", "结束时间", "促销名称", "促销类型", "商品范围"]
    cells = ["P123", "生效中", "2026-12-01 00:00:00", "2026-12-31 00:00:00", "合成活动", "测试", "分类"]
    page.set_content(f"""
    <div class="unex-org-select"><span class="ant-select-selection-selected-value">{first_store}</span></div>
    <main><table><tr>{''.join(f'<th>{v}</th>' for v in headers)}</tr>
    <tr class="ant-table-row">{''.join(f'<td>{v}</td>' for v in cells)}</tr></table>
    <div class="ant-pagination">共 2 条 <span class="ant-pagination-item-active">1</span>
    <button class="ant-pagination-next">下一页</button></div></main>""")
    page.locator('button').evaluate("""(b, store) => b.onclick = () => {
      document.querySelector('.ant-select-selection-selected-value').innerText=store;
      document.querySelector('.ant-pagination-item-active').innerText='2';
      document.querySelector('td').innerText='P456';
      b.classList.add('ant-pagination-disabled');
    }""", second_store)
    if change_at == "neither":
        observed = collector.collect_activities()
        assert [item["activity_id"] for item in observed] == ["P123", "P456"]
    else:
        with pytest.raises(CollectionError):
            collector.collect_activities()
        assert not any(ev["kind"] == "activity_list" for ev in collector.evidence)


@pytest.mark.parametrize("root,script", [('[role="dialog"]', SNAPSHOT_JS), ("main", DETAIL_JS)])
def test_other_store_hidden_from_snapshot_and_activity_detail(page, collector, root, script):
    page.set_content('<main>foreign</main><div role="dialog">foreign</div>'
                     '<div class="unex-org-select"><span class="ant-select-selection-selected-value">其他店铺</span></div>')
    assert page.evaluate(script, [root, collector.store]) is None
    with pytest.raises(CollectionError):
        collector._scoped_dom(page, script, root)


@pytest.mark.parametrize("brand,store,other", [("ANF", "ANF0S01", "HCO0S01"), ("HCO", "HCO0S01", "ANF0S01")])
def test_product_query_rejects_mismatched_store_before_sending_and_on_return(page, collector, brand, store, other):
    collector.set_brand(brand)
    page.set_content('<div class="unex-org-select"><span class="ant-select-selection-selected-value"></span></div>')
    selected = page.locator("span")
    selected.evaluate("(el,store)=>el.innerText=store", collector.store)
    calls = []
    class Transport:
        def post(self, url, data, **kwargs):
            calls.append(data["storeCode"])
            selected.evaluate("el=>el.innerText='另一店铺'")
            return SimpleNamespace(dispose=lambda: None)
    guarded = SimpleNamespace(url=page.url, locator=page.locator, context=SimpleNamespace(request=Transport()))
    with pytest.raises(CollectionError):
        collector._request_product_data(guarded, {"storeCode":[other]}, 1)
    assert calls == []
    with pytest.raises(CollectionError):
        collector._request_product_data(guarded, {"storeCode":[store]}, 1)
    assert calls == [[store]]


@pytest.mark.parametrize("count", [0, 2])
@pytest.mark.parametrize("root,script", [('main', DETAIL_JS), ('[role="dialog"]', SNAPSHOT_JS)])
def test_scope_requires_one_selected_store(page, collector, count, root, script):
    selected = '<span class="ant-select-selection-selected-value">' + collector.store + '</span>'
    page.set_content('<div class="unex-org-select">' + selected * count + '</div>'
                     '<main>合成详情</main><div role="dialog">合成商品</div>')
    with pytest.raises(CollectionError):
        collector._scoped_dom(page, script, root)


@pytest.mark.parametrize("changed", ["store", "page", "loading", "total", "none"])
def test_snapshot_rechecks_scope_and_page_after_wait(page, collector, changed):
    page.set_content('<div class="unex-org-select"><span class="ant-select-selection-selected-value">'
                     + collector.store + '</span></div><main>'
                     '<table><tr class="ant-table-row"><td>P123</td></tr></table>'
                     '<div class="ant-pagination">共 1 条 <span class="ant-pagination-item-active">1</span></div>'
                     '</main>')
    # Reproduce the asynchronous boundary between the completed wait and the actual DOM read.
    # The production snapshot must recheck the same DOM that supplies its rows.
    def wait_then_change(script, **kwargs):
        page.wait_for_function(script, **kwargs)
        page.evaluate("""changed => {
          if(changed==='store') document.querySelector('.ant-select-selection-selected-value').innerText='其他店铺';
          if(changed==='page') document.querySelector('.ant-pagination-item-active').innerText='2';
          if(changed==='loading') document.querySelector('main').insertAdjacentHTML('beforeend','<i class="ant-spin-spinning"></i>');
          if(changed==='total') document.querySelector('.ant-pagination').firstChild.textContent='总数未知';
        }""", changed)
    guarded = SimpleNamespace(url=page.url, wait_for_function=wait_then_change, evaluate=page.evaluate)
    if changed == 'none':
        assert collector._snapshot(guarded, 'main')['rows'] == [['P123']]
    else:
        with pytest.raises(CollectionError):
            collector._snapshot(guarded, 'main')


def test_snapshot_timeout_cannot_read_a_different_store(page, collector):
    from playwright.sync_api import TimeoutError as PlaywrightTimeout
    page.set_content('<div class="unex-org-select"><span class="ant-select-selection-selected-value">其他店铺</span></div>'
                     '<main><table><tr class="ant-table-row"><td>不应读取</td></tr></table></main>')
    def timed_out(*args, **kwargs):
        raise PlaywrightTimeout('合成等待超时')
    guarded = SimpleNamespace(url=page.url, wait_for_function=timed_out, evaluate=page.evaluate)
    with pytest.raises(CollectionError):
        collector._snapshot(guarded, 'main')
    assert collector.evidence == []


def test_read_activity_rechecks_store_with_detail_in_one_dom_read(page, collector, monkeypatch):
    headers = ["促销ID", "状态", "开始时间", "结束时间", "促销名称", "促销类型", "商品范围", "操作"]
    cells = ["P123", "生效中", "2026-12-01 00:00:00", "2026-12-31 00:00:00", "合成活动", "测试", "分类"]
    page.set_content('<div class="unex-org-select"><span class="ant-select-selection-selected-value">'
                     + collector.store + '</span></div><main>'
                     '<form><div class="ant-form-item"><label>促销ID：</label><input></div>'
                     '<button type="button">查 询</button></form>'
                     '<table><tr>' + ''.join(f'<th>{v}</th>' for v in headers) + '</tr>'
                     '<tr class="ant-table-row" data-row-key="P123">'
                     + ''.join(f'<td>{v}</td>' for v in cells) + '<td><button>查看</button></td></tr></table>'
                     '<div class="ant-pagination">共 1 条 <span class="ant-pagination-item-active">1</span></div>'
                     '<div>促销详情</div><div>展示标签：P123</div></main>')
    def wait_then_change(script, **kwargs):
        page.wait_for_function(script, **kwargs)
        if '展示标签：' in script:
            page.locator('.ant-select-selection-selected-value').evaluate("el=>el.innerText='其他店铺'")
    guarded = SimpleNamespace(url=page.url, locator=page.locator, get_by_text=page.get_by_text,
                              get_by_role=page.get_by_role, wait_for_function=wait_then_change, evaluate=page.evaluate)
    monkeypatch.setattr(collector, '_navigate_list', lambda: guarded)
    with pytest.raises(CollectionError, match='店铺或数据区域已变化'):
        collector.read_activity('P123')
    assert not any(ev['kind'] == 'activity_detail' for ev in collector.evidence)

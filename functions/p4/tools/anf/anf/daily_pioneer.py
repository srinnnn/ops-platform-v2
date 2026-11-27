"""PW UI response contracts for daily trade exports. No authentication copying."""
from datetime import date, datetime, timedelta
from hashlib import sha256
import json
from pathlib import Path
import re
from time import monotonic
from urllib.parse import urlsplit

from playwright.sync_api import Error as PlaywrightError, TimeoutError as PlaywrightTimeout

from .daily_models import DailyTradeFiles
from .daily_trade import read_daily_orders, read_daily_refunds
from .domain import CollectionError, LoginRequired, SHANGHAI, store_for_brand
from .service import hash_file


STORE_CODES = {'ANF': 'ANF0S01', 'HCO': 'HCO0S01'}
UNEX_ORDERS_URL = 'https://unexapi.baozun.com/order-2/admin/orders'
OMS_ORDER_PATH = '/oms4/som-trade/tradeOrder/search'
OMS_REFUND_PATH = '/oms4/som-trade/tradeReturn/search'


def _payment_bounds(payment_date: date) -> tuple[datetime, datetime]:
    if type(payment_date) is not date: raise CollectionError('支付日期无效')
    start = datetime.combine(payment_date, datetime.min.time(), tzinfo=SHANGHAI)
    return start, start + timedelta(days=1)


def order_creation_window(payment_date: date) -> tuple[datetime, datetime]:
    start, end = _payment_bounds(payment_date)
    return start-timedelta(days=89), end-timedelta(seconds=1)


def refund_query_windows(payment_date: date, collected_at: datetime) -> tuple[tuple[datetime, datetime], ...]:
    start, _ = _payment_bounds(payment_date)
    if not isinstance(collected_at, datetime) or collected_at.tzinfo is None:
        raise CollectionError('退款采集时刻必须包含时区')
    end = collected_at.astimezone(SHANGHAI).replace(microsecond=0)
    if start > end: raise CollectionError('退款查询日期晚于采集时刻')
    windows = []
    while start <= end:
        stop = min(start+timedelta(days=90)-timedelta(seconds=1), end)
        windows.append((start, stop)); start = stop+timedelta(seconds=1)
    return tuple(windows)


def parse_unex_payment_page(payload: dict, response: dict, brand: str, payment_date: date,
                            offset: int, expected_total: int | None, seen: set[str]) -> tuple[int, tuple[str, ...], tuple[str, ...]]:
    """Validate observed payment-only query and every returned order identity.

    The UI end is inclusive. Only the exact next-day midnight boundary may be
    present and is excluded from the selected reporting cohort, while still
    counting toward the source pagination offset.
    """
    store_for_brand(brand)
    start, end = _payment_bounds(payment_date)
    expected_scope = {'payTimeStart': start.strftime('%Y-%m-%d %H:%M:%S %z'),
                      'payTimeEnd': end.strftime('%Y-%m-%d %H:%M:%S %z'),
                      'storeCodes': [STORE_CODES[brand]]}
    if (not isinstance(payload, dict) or set(payload) != {'pageParam', 'searchParam'}
            or payload['searchParam'] != expected_scope or type(offset) is not int or offset < 0
            or len(seen) != offset or not isinstance(payload['pageParam'], dict)
            or set(payload['pageParam']) != {'needTotalElements', 'size', 'offset'}
            or payload['pageParam']['needTotalElements'] is not True
            or type(payload['pageParam']['size']) is not int or payload['pageParam']['size'] != 50
            or type(payload['pageParam']['offset']) is not int or payload['pageParam']['offset'] != offset):
        raise CollectionError('UNEX支付查询条件或分页范围发生变化')
    if not isinstance(response, dict) or response.get('success') is not True or response.get('code') != '200':
        raise CollectionError('UNEX订单查询未成功，未重试')
    data = response.get('data')
    if not isinstance(data, dict): raise CollectionError('UNEX订单响应结构变化')
    total, rows = data.get('totalElements'), data.get('content')
    if (type(total) is not int or total < 0 or total < offset
            or expected_total is not None and total != expected_total
            or not isinstance(rows, list) or len(rows) != min(50, total-offset)):
        raise CollectionError('UNEX订单总数变化或当前页不完整')
    all_ids, selected = [], []
    for row in rows:
        if not isinstance(row, dict): raise CollectionError('UNEX订单行结构变化')
        order_id = row.get('orderNo')
        if (not isinstance(order_id, str) or not order_id.strip() or order_id != order_id.strip()
                or order_id in seen or order_id in all_ids or row.get('storeCode') != STORE_CODES[brand]):
            raise CollectionError('UNEX订单编号重复、缺失或店铺错误')
        try:
            paid = datetime.strptime(row['fullPaidAt'], '%Y-%m-%d %H:%M:%S %z').astimezone(SHANGHAI)
        except (KeyError, TypeError, ValueError) as exc:
            raise CollectionError('UNEX完整支付时间无法识别') from exc
        if not start <= paid <= end: raise CollectionError('UNEX订单支付时间超出查询范围')
        all_ids.append(order_id)
        if paid < end: selected.append(order_id)
    return total, tuple(all_ids), tuple(selected)


def reconcile_order_cohort(expected: set[str], exported: set[str]) -> dict:
    if (not isinstance(expected, set) or not isinstance(exported, set)
            or any(not isinstance(value, str) or not value.strip() for value in expected | exported)):
        raise CollectionError('订单集合证据无效')
    if expected != exported:
        raise CollectionError(f'支付日全量订单与导出不一致：缺{len(expected-exported)}笔，多{len(exported-expected)}笔')
    return {'same_order_set': True, 'order_count': len(expected),
            'order_set_sha256': sha256(json.dumps(sorted(expected)).encode('utf-8')).hexdigest()}


def reconcile_business_order_cohort(expected: set[str], orders) -> dict:
    exported = {line.order_id for line in orders.lines}
    extras = exported - expected
    for order_id in extras:
        rows = [line for line in orders.lines if line.order_id == order_id]
        if any(line.report_eligible or not any('65积分加钱' in tag for tag in line.tags) for line in rows):
            raise CollectionError('订单导出包含未证明可排除的额外订单')
    proof = reconcile_order_cohort(expected, exported - extras)
    return {**proof, 'excluded_extra_count': len(extras)}


def validate_oms_scope(wrapper: dict, response: dict, expected_scope: dict) -> int:
    # Never access, copy, validate or return httpOptions/authentication members.
    params = wrapper.get('params') if isinstance(wrapper, dict) else None
    page = wrapper.get('page') if isinstance(wrapper, dict) else None
    if params != expected_scope or not isinstance(params, dict) or not isinstance(page, dict):
        raise CollectionError('OMS查询条件不一致或存在未清除的额外筛选')
    data = response.get('data') if isinstance(response, dict) else None
    if (not isinstance(response, dict) or response.get('isSuccess') is not True or not isinstance(data, dict)
            or type(data.get('count')) is not int or data['count'] < 0 or not isinstance(data.get('items'), list)):
        raise CollectionError('OMS查询未成功或响应结构变化')
    if data['count'] < len(data['items']): raise CollectionError('OMS查询页条数大于总数')
    return data['count']


def _timeout_ms(browser) -> int:
    browser._check()
    return max(1, int(min(browser.page_timeout, browser.deadline-monotonic())*1000))


def _allowed_page(page):
    host = urlsplit(page.url).hostname
    if host == 'account-dop.baozun.com': raise LoginRequired('请在专用Chrome完成Pioneer登录')
    if host != 'pioneer.baozun.com': raise CollectionError('当前浏览器不在Pioneer，未执行导出')


def _store(browser, page, brand):
    _allowed_page(page); browser.set_brand(brand)
    selector = page.locator('.unex-org-select .ant-select-selection-selected-value')
    selector.wait_for(state='visible', timeout=_timeout_ms(browser))
    if selector.inner_text().strip() != store_for_brand(brand):
        page.locator('.unex-org-select [role="combobox"]').click()
        page.get_by_role('option').filter(has_text=store_for_brand(brand)).click()
        page.wait_for_function('v=>document.querySelector(".unex-org-select .ant-select-selection-selected-value")?.innerText.trim()===v',
                               arg=store_for_brand(brand), timeout=_timeout_ms(browser))
    browser._assert_store(page)


def _menu(browser, page, title):
    menu = page.locator('.ant-menu-item:visible').filter(has_text=re.compile('^'+re.escape(title)+'$'))
    if not menu.count():
        parent = page.locator('.ant-menu-submenu-title:visible').filter(has_text=re.compile('^订单管理$'))
        if parent.count() == 1 and 'ant-menu-submenu-open' not in (parent.locator('..').get_attribute('class') or ''):
            parent.click(timeout=_timeout_ms(browser))
    menu.wait_for(state='visible', timeout=_timeout_ms(browser)); menu.click()
    tab = page.locator('[role="tab"]:visible').filter(has_text=re.compile('^'+re.escape(title)+'$'))
    if tab.count() == 1: tab.click()


def _oms_frame(browser, page, kind):
    title = '订单查询' if kind == 'ORDERS' else '售后查询'
    path = '/trade/order-manage-list' if kind == 'ORDERS' else '/trade/after-sales-list'
    _menu(browser, page, title)
    deadline = monotonic()+min(browser.page_timeout, browser.deadline-monotonic())
    while monotonic() < deadline:
        browser._check(); _allowed_page(page)
        for frame in page.frames:
            location = urlsplit(frame.url)
            if location.hostname == 'oms4.baozun.com' and location.path.endswith(path):
                try:
                    if frame.frame_element().is_visible(): return frame
                except PlaywrightError: continue  # Detached frame while cached tabs change.
        page.wait_for_timeout(100)
    raise CollectionError('OMS当前查询页iframe未就绪；未导出或重试')


def _oms_more_payment(browser, frame):
    frame.get_by_text('更多', exact=True).click(timeout=_timeout_ms(browser))
    modal = frame.locator('.ant-modal-content:visible')
    modal.wait_for(state='visible', timeout=_timeout_ms(browser))
    if '选择查询字段' not in modal.inner_text(): raise CollectionError('OMS查询字段对话框变化')
    labels = modal.locator('label')
    for index in range(labels.count()):
        label = labels.nth(index); control = label.locator('input')
        if control.count() != 1 or control.is_disabled(): continue
        if label.inner_text().strip() == '支付时间': control.check()
        else: control.uncheck()
    modal.locator('.ant-modal-footer button.ant-btn-primary').click()
    frame.locator('#_payTime').wait_for(state='visible', timeout=_timeout_ms(browser))


def _oms_range(browser, page, frame, picker_id, start, end):
    values = [start.strftime('%Y-%m-%d %H:%M:%S'), end.strftime('%Y-%m-%d %H:%M:%S')]
    picker = frame.locator('#'+picker_id)
    controls = picker.locator('input.ant-calendar-range-picker-input')
    if any(controls.evaluate_all('(es)=>es.map(e=>e.value)')):
        picker.hover(); picker.locator('.ant-calendar-picker-clear').click(timeout=_timeout_ms(browser))
        frame.wait_for_function('(id)=>[...document.querySelectorAll("#"+id+" input.ant-calendar-range-picker-input")].every(e=>!e.value)',arg=picker_id,timeout=_timeout_ms(browser))
    controls.first.click()
    for index, value in enumerate(values):
        # Some OMS ranges commit and close on either Enter, even with an old end date.
        if not frame.locator('input.ant-calendar-input:visible').count():
            controls.nth(index).click(timeout=_timeout_ms(browser))
        field = frame.locator('input.ant-calendar-input:visible').nth(index)
        field.fill(value); field.press('Enter')
    confirmation = frame.locator('.ant-calendar-ok-btn:visible')
    def committed_without_popup():
        return (controls.evaluate_all('(es)=>es.map(e=>e.value)') == values
                and not frame.locator('input.ant-calendar-input:visible').count()
                and not confirmation.count())
    if not committed_without_popup():
        try:
            confirmation.click(timeout=_timeout_ms(browser))
        except PlaywrightTimeout:
            if not committed_without_popup(): raise
    frame.wait_for_function('(v)=>JSON.stringify([...document.querySelectorAll("#"+v.id+" input.ant-calendar-range-picker-input")].map(e=>e.value))===JSON.stringify(v.values)',
                            arg={'id': picker_id, 'values': values}, timeout=_timeout_ms(browser))
    frame.wait_for_function('''()=>![...document.querySelectorAll('input.ant-calendar-input,.ant-calendar-ok-btn')]
        .some(element=>element.getClientRects().length)''', timeout=_timeout_ms(browser))


def _matches(response, host, path):
    location = urlsplit(response.url)
    return location.hostname == host and location.path == path and response.request.method == 'POST'


def _response_json(response):
    if response.status == 401: raise LoginRequired('后台登录已失效，请重新登录')
    if response.status != 200: raise CollectionError('后台查询HTTP未成功，未自动重试')
    try: return response.json()
    except ValueError as exc: raise CollectionError('后台查询返回非JSON数据') from exc


def _oms_search(browser, page, frame, kind, expected):
    path = OMS_ORDER_PATH if kind == 'ORDERS' else OMS_REFUND_PATH
    with page.expect_response(lambda response: _matches(response, 'api-oms4.baozun.com', path), timeout=_timeout_ms(browser)) as pending:
        frame.get_by_text('搜索', exact=True).click(timeout=_timeout_ms(browser))
    reply = pending.value
    return validate_oms_scope(reply.request.post_data_json, _response_json(reply), expected)


def _unex_search(browser, page, click, *, expected_offset: int | None = None,
                 expected_scope: dict | None = None):
    def matches(response):
        if not _matches(response, 'unexapi.baozun.com', '/order-2/admin/orders'): return False
        try: payload = response.request.post_data_json
        except (ValueError, TypeError): return False
        if not isinstance(payload, dict): return False
        page_param = payload.get('pageParam')
        if expected_offset is not None and (not isinstance(page_param, dict)
                or type(page_param.get('offset')) is not int or page_param['offset'] != expected_offset): return False
        if expected_scope is not None and payload.get('searchParam') != expected_scope: return False
        return True
    with page.expect_response(matches, timeout=_timeout_ms(browser)) as pending:
        click()
    reply = pending.value
    return reply.request.post_data_json, _response_json(reply)


def _unex_first_page(browser, page, *, allow_missing: bool = False, expected_scope: dict | None = None):
    """Explicitly navigate to page one; query buttons may retain the last offset."""
    first = page.locator('.ant-pagination-item-1:visible')
    if first.count() == 0 and allow_missing: return None
    if first.count() != 1: raise CollectionError('UNEX首页页码无法唯一定位')
    if 'ant-pagination-item-active' in (first.get_attribute('class') or ''): return None
    payload, response = _unex_search(browser, page, lambda: first.click(timeout=_timeout_ms(browser)),
                                     expected_offset=0, expected_scope=expected_scope)
    parameter = payload.get('pageParam') if isinstance(payload, dict) else None
    if not isinstance(parameter, dict) or type(parameter.get('offset')) is not int or parameter['offset'] != 0:
        raise CollectionError('UNEX点击首页后实际查询仍非首页')
    return payload, response


def _unex_dates(browser, page, payment_date):
    page.get_by_role('button', name=re.compile(r'^重\s*置$')).click(timeout=_timeout_ms(browser))
    start, end = _payment_bounds(payment_date)
    form = page.locator('.ant-form-item:visible').filter(has=page.locator('label[title="支付时间："]'))
    controls = form.locator('input.ant-calendar-picker-input')
    if controls.count() != 2: raise CollectionError('UNEX支付日期控件结构变化')
    values = [start.strftime('%Y/%m/%d %H:%M'), end.strftime('%Y/%m/%d %H:%M')]
    for index, value in enumerate(values):
        controls.nth(index).click()
        field = page.locator('input.ant-calendar-input:visible')
        field.wait_for(state='visible', timeout=_timeout_ms(browser))
        if field.count() != 1: raise CollectionError('UNEX日期弹窗结构变化')
        field.fill(value); field.press('Enter')
        field.wait_for(state='hidden', timeout=_timeout_ms(browser))
    page.wait_for_function('''values=>{
        const forms=[...document.querySelectorAll('.ant-form-item')].filter(e=>e.getClientRects().length && e.querySelector('label[title="支付时间："]'));
        return forms.length===1 && JSON.stringify([...forms[0].querySelectorAll('input.ant-calendar-picker-input')].map(e=>e.value))===JSON.stringify(values);
    }''', arg=values, timeout=_timeout_ms(browser))
    if controls.evaluate_all('(es)=>es.map(e=>e.value)') != values:
        raise CollectionError('UNEX支付日期读回不一致')
    created = page.locator('.ant-form-item:visible').filter(has=page.locator('label[title="下单时间："]'))
    if any(created.locator('input').evaluate_all('(es)=>es.map(e=>e.value)')):
        raise CollectionError('UNEX仍残留下单日期筛选，不能证明支付日完整范围')


def _unex_cohort(browser, page, brand, payment_date, progress):
    _menu(browser, page, 'UNEX订单查询')
    page.locator('label[title="支付时间："]').wait_for(state='visible', timeout=_timeout_ms(browser))
    _unex_first_page(browser, page, allow_missing=True)
    _unex_dates(browser, page, payment_date)
    start, end = _payment_bounds(payment_date)
    expected_scope = {'payTimeStart': start.strftime('%Y-%m-%d %H:%M:%S %z'),
                      'payTimeEnd': end.strftime('%Y-%m-%d %H:%M:%S %z'), 'storeCodes': [STORE_CODES[brand]]}
    changer = page.locator('.ant-pagination-options-size-changer:visible')
    changer.wait_for(state='visible', timeout=_timeout_ms(browser))
    if not re.search(r'(?<!\d)50(?!\d)', changer.inner_text()):
        changer.click(); page.get_by_role('option', name='每页50条', exact=True).click()
    search = page.get_by_role('button', name=re.compile(r'^查\s*询$'))
    payload, response = _unex_search(browser, page, lambda: search.click(timeout=_timeout_ms(browser)),
                                     expected_offset=0, expected_scope=expected_scope)
    seen = set(); selected = set(); total = None; pages = 0; first_ids = None
    while True:
        browser._check(); browser._assert_store(page)
        total, all_ids, day_ids = parse_unex_payment_page(payload, response, brand, payment_date, len(seen), total, seen)
        if first_ids is None: first_ids = all_ids
        seen.update(all_ids); selected.update(day_ids); pages += 1
        progress(f'支付日订单完整性核对 {len(seen)}/{total}')
        if len(seen) == total: break
        next_page = page.locator('.ant-pagination-next:visible')
        if next_page.count() != 1 or 'ant-pagination-disabled' in (next_page.get_attribute('class') or ''):
            raise CollectionError('UNEX仍有未读订单但下一页不可用')
        payload, response = _unex_search(browser, page, lambda: next_page.click(timeout=_timeout_ms(browser)),
                                         expected_offset=len(seen), expected_scope=expected_scope)
    # Re-query the frozen scope; identity or count drift invalidates the collection.
    first = _unex_first_page(browser, page, expected_scope=expected_scope)
    if first is None:
        payload, response = _unex_search(browser, page, lambda: search.click(timeout=_timeout_ms(browser)),
                                         expected_offset=0, expected_scope=expected_scope)
    else:
        payload, response = first
    _, final_first, _ = parse_unex_payment_page(payload, response, brand, payment_date, 0, total, set())
    if final_first != first_ids: raise CollectionError('UNEX首屏数据发生变化，不能确认完整性')
    return selected, {'unex_pages': pages, 'source_total': total, 'payment_boundary_count': len(seen)-len(selected),
                      'scope': payload['searchParam']}


def _download(browser, page, frame, kind, destination):
    browser._check(); browser._assert_store(page)
    if destination.exists(): raise CollectionError('日报下载目标已存在，禁止覆盖或重复导出')
    if frame.locator('.ant-modal-content:visible').count():
        raise CollectionError('后台已有待处理对话框，请先人工确认或关闭；未重复发起导出')
    frame.get_by_text('导出' if kind == 'ORDERS' else '退款单导出', exact=True).click(timeout=_timeout_ms(browser))
    modal = frame.locator('.ant-modal-content:visible')
    modal.wait_for(state='visible', timeout=_timeout_ms(browser))
    confirm = modal.locator('.ant-modal-footer button.ant-btn-primary')
    if confirm.count() != 1 or confirm.inner_text().strip() != '导出':
        raise CollectionError('后台导出确认框结构变化，未确认导出')
    browser.evidence.append({'kind': 'daily_export_requested', 'source': kind, 'destination_name': destination.name})
    with browser.daily_download_scope(page):
        with page.expect_download(timeout=_timeout_ms(browser)) as pending:
            confirm.click(timeout=_timeout_ms(browser))
        download = pending.value
        # PW save_as/failure may await download completion; service watchdog keeps
        # the browser lock held if this non-interruptible call exceeds the task.
        if download.failure(): raise CollectionError('平台导出下载失败，未重新点击导出')
        browser._check()
        download.save_as(destination)
    browser._check()
    if not destination.is_file() or destination.stat().st_size == 0:
        raise CollectionError('平台下载文件为空或未完成')
    browser._assert_store(page)
    return hash_file(destination)


def collect_daily_trade(browser, brand: str, payment_date: date, output_dir: Path,
                         progress, on_file=None, *, as_of: datetime | None = None, include_refunds: bool = True) -> DailyTradeFiles:
    """Collect one brand/day with an independently reconciled payment cohort.

    Uses existing dedicated PW UI only. Cookie-only probes were unsuccessful;
    no request client, authentication headers or token extraction are used.
    Export confirmation is issued once; timeout/failure never repeats export.
    """
    store_for_brand(brand)
    start, end = _payment_bounds(payment_date)
    if not isinstance(output_dir, Path) or output_dir.is_symlink() or output_dir.is_junction():
        raise CollectionError('日报下载目录无效')
    for ancestor in output_dir.parents:
        if ancestor.is_symlink() or ancestor.is_junction(): raise CollectionError('日报下载目录不能包含链接')
    if not browser.enable_daily_downloads: raise CollectionError('日报下载能力未启用')
    browser._check()
    now = datetime.now(SHANGHAI)
    if as_of is not None and (not isinstance(as_of, datetime) or as_of.tzinfo is None):
        raise CollectionError('日报采集截止时刻必须为包含时区的完整时间')
    if as_of is not None and as_of > now:
        raise CollectionError('日报采集截止时刻不能晚于当前时间')
    collected_at = (as_of.astimezone(SHANGHAI) if as_of is not None else now).replace(microsecond=0)
    if end > collected_at: raise CollectionError('支付日尚未完整结束，不能生成完整日报')
    started_at = now.isoformat()
    output_dir.mkdir(parents=True, exist_ok=True)
    browser.stage = '日报支付日订单查询'
    page = browser._page()
    page.goto('https://pioneer.baozun.com/frame/订单查询', wait_until='domcontentloaded', timeout=_timeout_ms(browser))
    _allowed_page(page); _store(browser, page, brand)
    expected_ids, roster_evidence = _unex_cohort(browser, page, brand, payment_date, progress)
    browser.stage = '日报订单筛选'
    frame = _oms_frame(browser, page, 'ORDERS')
    _oms_more_payment(browser, frame)
    creation_start, creation_end = order_creation_window(payment_date)
    _oms_range(browser, page, frame, '_createTime', creation_start, creation_end)
    _oms_range(browser, page, frame, '_payTime', start, end-timedelta(seconds=1))
    order_scope = {'shopCode': STORE_CODES[brand], 'startTime': creation_start.strftime('%Y-%m-%d %H:%M:%S'),
                   'endTime': creation_end.strftime('%Y-%m-%d %H:%M:%S'),
                   'payStartTime': start.strftime('%Y-%m-%d %H:%M:%S'),
                   'payEndTime': (end-timedelta(seconds=1)).strftime('%Y-%m-%d %H:%M:%S')}
    count = _oms_search(browser, page, frame, 'ORDERS', order_scope)
    progress('正在下载支付日订单明细')
    order_path = output_dir/'orders.xlsx'
    browser.stage = '日报订单导出'
    digest = _download(browser, page, frame, 'ORDERS', order_path)
    orders = read_daily_orders(order_path, brand, payment_date)
    exported_ids = {line.order_id for line in orders.lines}
    reconciliation = reconcile_business_order_cohort(expected_ids, orders)
    if count != len(exported_ids): raise CollectionError('OMS查询订单总数与导出订单数不一致')
    if _oms_search(browser, page, frame, 'ORDERS', order_scope) != count:
        raise CollectionError('订单导出期间查询总数发生变化')
    proof = {'kind': 'ORDERS', 'brand': brand, 'store': store_for_brand(brand),
             'payment_date': payment_date.isoformat(), 'sha256': digest, 'complete': True,
             'query_evidence': {**roster_evidence, **reconciliation, 'export_order_count': len(exported_ids),
                                'started_at': started_at, 'finished_at': datetime.now(SHANGHAI).isoformat(),
                                'as_of': collected_at.isoformat(),
                                'oms_scope': order_scope}}
    proofs = [proof]
    if on_file: on_file('ORDERS', order_path, proof)
    if not include_refunds:
        return DailyTradeFiles(order_path, (), tuple(proofs), True)
    frame = _oms_frame(browser, page, 'REFUNDS')
    refund_paths = []
    windows = refund_query_windows(payment_date, collected_at)
    for number, (window_start, window_end) in enumerate(windows, 1):
        browser.stage = '日报退款筛选'
        browser._check(); browser._assert_store(page)
        _oms_range(browser, page, frame, '_createTime', window_start, window_end)
        refund_scope = {'shopCode': STORE_CODES[brand], 'startTime': window_start.strftime('%Y-%m-%d %H:%M:%S'),
                        'endTime': window_end.strftime('%Y-%m-%d %H:%M:%S')}
        total = _oms_search(browser, page, frame, 'REFUNDS', refund_scope)
        progress(f'退款范围完整性核对 {number}/{len(windows)}')
        safe_window = {'start': refund_scope['startTime'], 'end': refund_scope['endTime'], 'source_total': total}
        base_proof = {'kind': 'REFUNDS', 'brand': brand, 'store': store_for_brand(brand),
                      'payment_date': payment_date.isoformat(), 'complete': True,
                      'query_evidence': {'scope': refund_scope, 'refund_windows': [safe_window],
                                         'completeness_status': 'DOWNLOADED_FILE_AUTHORITY',
                                         'as_of': collected_at.isoformat(),
                                         'started_at': started_at, 'finished_at': datetime.now(SHANGHAI).isoformat()}}
        if total == 0:
            proofs.append({**base_proof, 'source_case_count': 0, 'record_count': 0})
            continue
        path = output_dir/f'refunds-{number:03d}.xlsx'
        browser.stage = '日报退款导出'
        export_started = datetime.now(SHANGHAI).isoformat()
        digest = _download(browser, page, frame, 'REFUNDS', path)
        downloaded_at = datetime.now(SHANGHAI).isoformat()
        refunds = read_daily_refunds(path, brand)
        # UI counts after-sale cases; exported rows split by product/payment, so
        # row count intentionally is NOT compared to case count.
        proof = {**base_proof, 'sha256': digest, 'record_count': len(refunds.lines), 'complete': True,
                 'query_evidence': {**base_proof['query_evidence'],
                                    'as_of': downloaded_at, 'export_started_at': export_started,
                                    'download_completed_at': downloaded_at,
                                    'completeness_status': 'DOWNLOADED_FILE_AUTHORITY'}}
        proofs.append(proof); refund_paths.append(path)
        if on_file: on_file('REFUNDS', path, proof)
        # Downloaded ledger is authoritative; never equate case and ledger row counts.
    browser._check()
    if not refund_paths:
        proofs = [proof for proof in proofs if proof['kind'] != 'REFUNDS']
        proofs.append({'kind': 'REFUNDS', 'brand': brand, 'store': store_for_brand(brand),
                       'payment_date': payment_date.isoformat(), 'complete': True, 'source_case_count': 0, 'record_count': 0,
                       'query_evidence': {'refund_windows': [{'start': a.strftime('%Y-%m-%d %H:%M:%S'),
                                                             'end': b.strftime('%Y-%m-%d %H:%M:%S'),
                                                             'source_total': 0} for a, b in windows],
                                          'completeness_status': 'DOWNLOADED_FILE_AUTHORITY',
                                          'as_of': collected_at.isoformat(),
                                          'started_at': started_at, 'finished_at': datetime.now(SHANGHAI).isoformat()}})
    return DailyTradeFiles(order_path, tuple(refund_paths), tuple(proofs), True)

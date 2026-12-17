"""Only raw storefront reads and task-bound transport belong on the employee computer."""

from base64 import b64decode, b64encode
import json
import re
import time
from urllib.parse import urlsplit

import httpx

from .collector_stop_receipts import SCOPES
from .core_files import APP, BRAND, _id, _json, canonical, digest
from .stop_proof import strict_json
from .web_device_worker import ExecutionReconciliationRequired, Worker, portable_stop_context

STORE = SCOPES[APP][1]
SHOP = '碧柔官方旗舰店'
OMS_SHOP = '碧柔天猫官方旗舰店（新）'
OMS_CODE = 'BIORE0S04'
SELLER = 'https://qn.taobao.com/home.htm/coupon?defaultTab=itemCouponList'
ORDERS = 'https://oms4.baozun.com/promotion/promotion-gift-list?target=tail'
MAX_PACKET = 3 * 1024 * 1024
CHUNK_SIZE = 48 * 1024
# Never use page-wide text, an account menu option, or a notification as the active merchant.
CURRENT_SHOP = """() => {
    const nodes = [...document.querySelectorAll(
        ':is(header,[role="banner"]) :is([aria-label="当前店铺"],[data-current-shop],.current-shop-name)'
    )].filter(n=>!n.closest('menu,nav,ul,ol,[role="menu"],[role="listbox"],[role="option"],[role="alert"],[role="status"],[aria-hidden="true"],[hidden]')
        && n.checkVisibility({visibilityProperty:true,opacityProperty:true}));
    if(nodes.length>1)throw Error('BIORE_AMBIGUOUS_SHOP');
    return nodes[0]?.innerText?.trim() || null;
}"""
SOURCE_FIELDS = frozenset("""
    merchant oms shop_name shop_after item_id captured_at seller_session price_receipt success query received_at
    endpoint method body tagList itemIds curPage pageSize params itemId payload fields_sha256 can_show
    sku_present skus sku_id title origin_price activity_price price discounts extra_discounts name
    description amount active addition scope pages after_pages details after_details data shop_code
    spInfoOrderExtList specialType _submitted _submitting page size start skip httpOptions responseType
    _cache _loading _noEmitOnError sorts field type total activities id spDocNo shopCode shopName spName
    status lastModifyTime ruleType orderType spApply buyerMemo sellerMemo designationGuidesType
    shoppingGuides attendPromotionMemberSwitch attendPromotionMember repeatAttendCheck maxApplyNum
    firstOrderNotAttend rdOrderLabels groupNo groupName spOrderSourceTypes spInfoTimeSlotList paymentStatus
    tsStartTime tsEndTime isPresell timeType spRuleList rulePriority ruleDescription rulePrice ruleItemRows
    ruleTotalItemQty priceDoubled totalQtyDoubled skuQtyDoubled maxExecuteTimes spRuleDetailList rdSkuType
    rdSkuContent productTagCode productTagName comboApplyMode excludeComboTypeFlag excludeComboType
    rdTotalItemQty rdSkuRows skuList pfSkuId extCode extName extSkuType has_exclusions has_assembled
    spGiftList once giftApply spGiftSkuList skuCode skuName barCode qty gsPriority gsTotalCount invStatus
""".split())


def check_fields(value):
    if isinstance(value, dict):
        if not value.keys() <= SOURCE_FIELDS:
            raise ValueError('BIORE_UNEXPECTED_SOURCE_FIELD')
        for child in value.values():
            check_fields(child)
    elif isinstance(value, list):
        for child in value:
            check_fields(child)


def validate_sources(facts, item_ids):
    if not isinstance(facts, dict) or set(facts) != {'merchant', 'oms'}:
        raise ValueError('BIORE_BOTH_SOURCES_REQUIRED')
    check_fields(facts)
    rows = facts['merchant']
    if (not isinstance(rows, list) or len(rows) != len(item_ids)
            or any((row.get('shop_name'), row.get('shop_after')) != (SHOP, SHOP) for row in rows)
            or {row['item_id'] for row in rows} != item_ids):
        raise ValueError('BIORE_MERCHANT_SCOPE_MISMATCH')
    oms = facts['oms']
    if not isinstance(oms, dict) or oms.get('scope') != 'oms_tail_readonly_v1':
        raise ValueError('BIORE_OMS_SCOPE_MISMATCH')
    if (oms.get('shop_name'), oms.get('shop_after')) != (OMS_SHOP, OMS_SHOP):
        raise ValueError('BIORE_OMS_STORE_MISMATCH')
    for group in ('pages', 'after_pages', 'details', 'after_details'):
        receipts = oms.get(group)
        if not isinstance(receipts, list) or (group.endswith('pages') and not receipts):
            raise ValueError('BIORE_OMS_RECEIPTS_REQUIRED')
        for receipt in receipts:
            if receipt.get('shop_name') != OMS_SHOP or receipt.get('shop_code') != OMS_CODE:
                raise ValueError('BIORE_OMS_STORE_MISMATCH')
            data = receipt['data']
            for activity in data['activities'] if group.endswith('pages') else [data]:
                if activity.get('shopCode') != OMS_CODE or activity.get('shopName') != OMS_SHOP:
                    raise ValueError('BIORE_OMS_ACTIVITY_MISMATCH')


def browser_capture(browser, assets, packet, verify):
    """Run the existing extension's read functions in the managed, logged-in pages."""
    verify()
    reads = json.loads(assets)
    context = browser.context if browser.context is not None else browser.start()

    def open_shop(url, shop, channel):
        verify()
        progress = packet.get('progress')
        waiting = False
        page = context.new_page()
        page.goto(url, wait_until='domcontentloaded', timeout=20000)
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            verify()
            current = urlsplit(page.url)
            target = urlsplit(url)
            if (current.scheme, current.netloc, current.path) == (target.scheme, target.netloc, target.path):
                observed = page.evaluate(CURRENT_SHOP)
                if observed and observed != shop:
                    raise ValueError('BIORE_ACTIVE_SHOP_MISMATCH')
                if observed == shop:
                    if progress:
                        progress(channel, 'RUNNING')
                    return page
            if not waiting and progress and ('login' in current.netloc or 'login' in current.path
                                             or page.evaluate("() => document.body?.innerText.includes('登录')")):
                progress(channel, 'WAITING_LOGIN')
                waiting = True
            page.wait_for_timeout(1500)
        raise BioreReadInterrupted('BIORE_SHOP_LOGIN_REQUIRED')

    seller = open_shop(SELLER, SHOP, 'merchant')
    orders = open_shop(ORDERS, OMS_SHOP, 'oms')
    price_read = """async ([item,shop]) => {
        const currentShop = """ + CURRENT_SHOP + """;
        if(location.origin!=='https://qn.taobao.com'||location.pathname!=='/home.htm/coupon')return null;
        const shop_name=currentShop();
        if(shop_name!==shop)return null;
    """ + reads['sellerAccessCheck'] + reads['prices'] + """
        const seller_session=await sellerAccessCheck(item,true);
        if(!seller_session?.success||currentShop()!==shop_name)return null;
        const price_receipt=await sellerPriceRead(item);
        const shop_after=currentShop();
        if(price_receipt?.collector_error||shop_after!==shop_name)return null;
        return {item_id:item,shop_name,shop_after,seller_session,price_receipt,captured_at:new Date().toISOString()};
    }"""
    rows = []
    for item in packet['item_ids']:
        verify()
        row = seller.evaluate(price_read, [item, SHOP])
        if not row:
            raise ValueError('BIORE_MERCHANT_READ_INCOMPLETE')
        rows.append(row)
    # Verify the lease during pagination. The JS collector
    # independently checks both page and detail snapshots before returning the batch.
    verify()
    orders.evaluate("""() => {
        if(location.origin!=='https://oms4.baozun.com')throw Error('OMS_LOGIN_REQUIRED');
    """ + reads['oms'] + """
        window.__bioreDeviceRead={omsRead,prepareOms,collectOms};
    }""")
    orders.evaluate("""([start,end,expected]) => {
        const state=window.__bioreDeviceRead;
        const currentShop = """ + CURRENT_SHOP + """;
        const check = () => {
            const name=currentShop();
            if(name!==expected || location.pathname!=='/promotion/promotion-gift-list')
                throw Error('BIORE_OMS_STORE_MISMATCH');
            return name;
        };
        const shop_name=check();
        const query=async(action,value)=>{
            check();
            const response=await state.omsRead(action,value);
            const observed=check();
            if(!response.collector_error)response.shop_name=observed;
            return response;
        };
        state.prepareOms(query,ms=>new Promise(r=>setTimeout(r,ms)))
            .then(()=>state.collectOms(query,start,end,async()=>{}))
            .then(value=>{state.result={...value,shop_name,shop_after:check()}})
            .catch(()=>{state.failed=true});
    }""", [packet['phase_start'], packet['phase_end'], OMS_SHOP])
    deadline = time.monotonic() + 720
    while time.monotonic() < deadline:
        verify()
        state = orders.evaluate("""() => {
            const state=window.__bioreDeviceRead;
            if(!state || state.failed || location.origin!=='https://oms4.baozun.com')return false;
            return state.result ?? null;
        }""")
        if state is False:
            break
        if state:
            return {'merchant': rows, 'oms': state}
        orders.wait_for_timeout(1500)
    raise ValueError('BIORE_ORDERS_READ_INCOMPLETE')


def check_scope(value, assignment):
    expected = dict(task_id=assignment['task_id'], execution_id=assignment['execution_id'],
                    application_id=APP, brand_id=BRAND, shop_id=STORE, tool='biore', operation='review')
    if not isinstance(value, dict) or any(value.get(k) != v for k, v in expected.items()):
        raise ExecutionReconciliationRequired('BIORE_SCOPE_MISMATCH')


class BioreArchivePending(ExecutionReconciliationRequired):
    """Only the signed snapshot may be read again under the current lease."""


class BioreReadInterrupted(ExecutionReconciliationRequired):
    """The browser stopped during a read and its shutdown was confirmed."""


class BioreDevice:
    def __init__(self, remote, assignment, *, verify_lease, crypt):
        if not callable(crypt):
            raise ValueError('BIORE_DEVICE_ENCRYPTION_REQUIRED')
        self.crypt = crypt
        self.retry_sent = self.received = False
        self.tid = _id(assignment['task_id'])
        if (not re.fullmatch('[a-f0-9]{32}', self.tid) or assignment.get('payload_ref') != self.tid
                or assignment.get('execution_target') != 'EMPLOYEE_AGENT'
                or assignment.get('shop_id', STORE) != STORE
                or (assignment.get('brand_id'), assignment.get('application_id')) != (BRAND, APP)):
            raise ValueError('BIORE_ASSIGNMENT_MISMATCH')
        self.remote, self.verify, self.assignment = remote, verify_lease, assignment
        self.path = '/api/p4/v2/tasks/' + self.tid
        self.headers = Worker.lease_headers(assignment)

    def collect(self, launch, shutdown):
        try:
            self.prepare(launch)
        except Exception as exc:
            # This also covers Playwright's Error and TimeoutError. A new browser
            # must never be started unless the old owner confirmed shutdown.
            self.saved = {'stage': 'BEFORE_CAPTURE'}
            shutdown(self)
            if isinstance(exc, (ValueError, KeyError, TypeError, RuntimeError, httpx.HTTPStatusError)):
                raise
            raise BioreReadInterrupted('BIORE_READ_INTERRUPTED') from exc
        shutdown(self)
        self.upload()
        return self.report()

    def prepare(self, launch):
        self.verify()
        task = _json(self.remote.get(self.path + '/collector-context', headers=self.headers))
        check_scope(task, self.assignment)
        portable_stop_context(self.remote, self.assignment, task)
        items = task.get('item_ids')
        if (task.get('shop_name') != SHOP or not re.fullmatch('[a-f0-9]{64}', task['standard_sha256'])
                or not isinstance(items, list) or not items or len(set(items)) != len(items)
                or any(not re.fullmatch('[0-9]{5,30}', item) for item in items)):
            raise ValueError('BIORE_INPUT_SCOPE_MISMATCH')
        self.verify()
        def progress(channel, state):
            self.verify()
            reply = _json(self.remote.post(self.path + '/progress', headers=self.headers,
                          json={'execution_id': self.assignment['execution_id'], 'channel':channel, 'status':state}))
            if reply.get('task_id') != self.tid:
                raise ValueError('BIORE_PROGRESS_SCOPE_MISMATCH')

        packet = {k: task[k] for k in ('item_ids', 'phase_start', 'phase_end')}
        facts = launch(dict(packet, progress=progress), self.verify)
        validate_sources(facts, set(items))
        packet = {k: task[k] for k in ('task_id', 'execution_id', 'standard_sha256')} | {'facts': facts}
        self.content = canonical(packet)
        if len(self.content) > MAX_PACKET:
            raise ValueError('BIORE_CAPTURE_TOO_LARGE')
        # CurrentUser DPAPI outputs must fit the employee agent's 64 KiB limit.
        # The shutdown signature binds all chunks in order to this exact lease.
        encrypted = [b64encode(self.crypt(self.content[i:i+CHUNK_SIZE])).decode('ascii')
                     for i in range(0, len(self.content), CHUNK_SIZE)]
        self.saved = dict(standard_sha256=task['standard_sha256'], capture_sha256=digest(facts),
                          encrypted=encrypted)

    def upload(self):
        self.verify()
        try:
            response = self.remote.post(self.path + '/collector-captures',
                                        headers={**self.headers, 'Content-Type': 'application/json'},
                                        content=self.content)
            if response.status_code < 500:
                response.raise_for_status()
                self.received = True
        except httpx.TransportError:
            pass

    def snapshot(self):
        return self.saved

    def restore(self, snapshot):
        self.saved = snapshot
        try:
            chunks = snapshot['encrypted']
            if not isinstance(chunks, list) or not 1 <= len(chunks) <= MAX_PACKET // CHUNK_SIZE:
                raise ValueError()
            self.content = b''.join(self.crypt(b64decode(part, validate=True), decrypt=True) for part in chunks)
            packet = strict_json(self.content)
            if (len(self.content) > MAX_PACKET or self.content != canonical(packet)
                    or set(packet) != {'task_id', 'execution_id', 'standard_sha256', 'facts'}
                    or packet['task_id'] != self.tid or packet['execution_id'] != self.assignment['execution_id']
                    or packet['standard_sha256'] != snapshot['standard_sha256']
                    or digest(packet['facts']) != snapshot['capture_sha256']):
                raise ValueError()
        except (KeyError, TypeError, ValueError, RuntimeError, OSError, RecursionError):
            raise ExecutionReconciliationRequired('BIORE_PENDING_PACKET_INVALID') from None

    def report(self):
        for attempt in range(5):
            if attempt:
                time.sleep(3)
            self.verify()
            try:
                response = self.remote.get(self.path + '/collector-result', headers=self.headers, timeout=10)
                if response.status_code == 503:
                    continue
                if response.status_code == 409:
                    missing = dict(code='BIORE_CAPTURE_NOT_RECEIVED', task_id=self.tid,
                                   execution_id=self.assignment['execution_id'], standard_sha256=self.saved['standard_sha256'])
                    if self.received or self.retry_sent or _missing_receipt(response) != missing:
                        raise ExecutionReconciliationRequired('BIORE_RECEIPT_UNCONFIRMED')
                    self.retry_sent = True
                    self.upload()
                    continue
                result = _json(response)
            except httpx.TransportError:
                continue
            check_scope(result, self.assignment)
            if (any(result.get(k) != self.saved[k] for k in ('standard_sha256', 'capture_sha256'))
                    or result.get('state') != 'INCOMPLETE' or result.get('file_archive', {}).get('state') != 'VERIFIED'
                    or not isinstance(result.get('result'), dict)):
                raise ExecutionReconciliationRequired('BIORE_RESULT_MISMATCH')
            return {'result_id': self.tid, 'result_sha256': digest(result['result'])}
        raise BioreArchivePending('BIORE_ARCHIVE_PENDING')


def _missing_receipt(response):
    try:
        return strict_json(response.content)['detail']
    except (KeyError, ValueError, TypeError, RecursionError):
        return None

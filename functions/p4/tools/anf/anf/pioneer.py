"""Pioneer read-only queries and explicitly scoped daily-report downloads."""
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import dataclass, field, replace
from datetime import datetime
from hashlib import sha256
from pathlib import Path
from time import monotonic
from urllib.parse import urlsplit
import logging
import json
import re
from threading import Event

from playwright.sync_api import sync_playwright, Error as PlaywrightError, TimeoutError as PlaywrightTimeout

from .domain import Activity, CollectionError, LoginRequired, ReviewError, SHANGHAI, STORE_NAME, store_for_brand, normalize_product_code

LOGGER = logging.getLogger(__name__)
LIST_URL = "https://pioneer.baozun.com/marketing/promotion/list"
DETAIL_ID = re.compile(r"P\d+\Z")
KNOWN_STORES = (STORE_NAME, "HCO微信小程序旗舰店")
KNOWN_STATUSES = {"创建中", "待审核", "审核通过", "审核拒绝", "生效中", "已终止", "创建失败", "审核中", "终止中", "已过期"}
PRODUCT_SEARCH_URL = 'https://unexapi.baozun.com/pd-searcher/products/search-list'
PRODUCT_STORE_CODES = {'ANF':'ANF0S01','HCO':'HCO0S01'}
PRODUCT_RETRY_DELAYS = (2,5)


@dataclass(frozen=True)
class ProductPage:
    page: int
    source_total: int
    codes: tuple[str, ...]
    source: str
    scope_sha256: str
    retry_count: int
    collected_at: str
    activity_id: str
    store: str

    def __post_init__(self):
        if (type(self.page) is not int or self.page<1 or type(self.source_total) is not int or self.source_total<0
                or self.source not in ('DATA_QUERY','PAGE') or type(self.retry_count) is not int or not 0<=self.retry_count<=2
                or len(self.codes)>self.source_total or (not self.codes and not (self.page==1 and self.source_total==0))
                or not re.fullmatch(r'P\d+',self.activity_id) or self.store not in KNOWN_STORES
                or (self.source=='DATA_QUERY' and not re.fullmatch('[a-f0-9]{64}',self.scope_sha256))):
            raise CollectionError('商品页留存元数据无效')
        for code in self.codes:
            if normalize_product_code(code)!=code:raise CollectionError('商品页编码未规范化')
        if datetime.fromisoformat(self.collected_at).tzinfo is None:raise CollectionError('商品页采集时间缺少时区')


def validate_product_search_query(payload: object, brand: str) -> dict:
    """Accept only the observed product preview query; preserve its entire scope tree."""
    store_for_brand(brand)
    fields={'needTotalElements','offset','size','businessCode','lang','tenantCode',
            'keyWordWhiteList','phraseQuery','storeCode','salesOrgCode','conditionRoot'}
    if (not isinstance(payload,dict) or set(payload)!=fields
            or payload['needTotalElements'] is not True or payload['businessCode']!='PC'
            or payload['lang']!='ZH_CN' or payload['tenantCode']!='ANF'
            or payload['storeCode']!=[PRODUCT_STORE_CODES[brand]]
            or type(payload['offset']) is not int or payload['offset']<0
            or type(payload['size']) is not int or payload['size'] not in (20,50,100)
            or not isinstance(payload['conditionRoot'],dict) or not payload['conditionRoot']
            or payload['keyWordWhiteList']!=['title','subTitle'] or payload['phraseQuery'] is not True
            or not isinstance(payload['salesOrgCode'],list)):
        raise CollectionError('商品查询契约或店铺范围无法确认，未执行数据查询；可手动选择兼容翻页')
    # Scope data is never authentication material; reject unknown sensitive fields at any depth.
    def check_scope(value):
        if isinstance(value,dict):
            for key,item in value.items():
                if not isinstance(key,str) or re.search(r'password|cookie|token|authorization|secret|signature|credential',key,re.I):
                    raise CollectionError('商品查询包含未允许的认证字段，已停止')
                check_scope(item)
        elif isinstance(value,list):
            for item in value:check_scope(item)
    check_scope(payload)
    return deepcopy(payload)


def parse_product_search_response(data: object, offset: int, size: int, allow_full: bool = False) -> tuple[int,list[str]]:
    if not isinstance(data,dict) or data.get('success') is not True or data.get('code')!='0':
        raise CollectionError('商品查询业务响应失败或契约变化，未重试')
    body=data.get('data')
    if (not isinstance(body,dict) or type(body.get('count')) is not int or body['count']<0
            or not isinstance(body.get('results'),list)):
        raise CollectionError('商品查询缺少有效总数或结果列表')
    total,items=body['count'],body['results']
    full=allow_full and offset==0 and len(items)==total
    if (offset<0 or size<=0 or (offset>=total and not (offset==0 and total==0))
            or (not full and len(items)!=min(size,max(0,total-offset)))):
        raise CollectionError('商品查询分页条数不足或超出预期，不能确认完整性')
    codes=[]
    for item in items:
        try:
            if not isinstance(item,dict):raise ReviewError('invalid item')
            codes.append(normalize_product_code(item.get('spuCode')))
        except ReviewError as exc:
            raise CollectionError('商品查询记录缺少完整文本SPU编码') from exc
    return total,codes


def _page_product_codes(snapshot: dict) -> list[str]:
    if snapshot['headers'] != ['商品信息', '商品名称', '销售价', '上下架状态']:
        raise CollectionError('商品预览字段发生变化')
    codes = []
    for row in snapshot['rows']:
        match = re.search(r'SPU编码:\s*(\S+)', row[0]) if row and isinstance(row[0], str) else None
        if not match:
            raise CollectionError('商品记录缺失 SPU 编码')
        codes.append(match[1])
    return codes


def product_scope_sha256(payload: dict) -> str:
    scope={key:value for key,value in payload.items() if key not in ('offset','size')}
    return sha256(json.dumps(scope,sort_keys=True,ensure_ascii=False,separators=(',',':')).encode()).hexdigest()


def parse_source_datetime(value: str) -> datetime:
    if not isinstance(value, str) or not value.strip():
        raise CollectionError('后台日期为空或类型无效')
    try:
        return datetime.strptime(value.strip().replace("/", "-"), "%Y-%m-%d %H:%M:%S").replace(tzinfo=SHANGHAI)
    except ValueError as exc:
        raise CollectionError("后台日期格式无法识别") from exc


def parse_detail_text(text: str, expected_id: str, status: str) -> Activity:
    def extract(pattern: str, description: str) -> str:
        match = re.search(pattern, text)
        if not match:
            raise CollectionError(f"活动详情缺少或无法识别：{description}")
        return match.group(1).strip()

    activity_id = extract(r"促销ID[:：]\s*(P\d+)\b", "促销ID")
    if activity_id != expected_id:
        raise CollectionError("实际活动 ID 与所选活动不一致")
    name = extract(r"(?:^|\n)名称[:：]\s*([\s\S]*?)\s*优先级[:：]", "名称")
    dates = extract(r"有效日期[:：]\s*([\s\S]*?)\s*促销ID[:：]", "有效日期")
    pair = re.fullmatch(r"(\d{4}[-/]\d\d[-/]\d\d \d\d:\d\d:\d\d)\s*-\s*(\d{4}[-/]\d\d[-/]\d\d \d\d:\d\d:\d\d)", dates)
    if not pair:
        raise CollectionError("活动有效日期边界无法识别")
    label = extract(r"展示标签[:：]\s*([\s\S]*?)\s*(?:成本来源|订单活动备注)[:：]", "展示标签字段")
    if label == "--":
        label = ""
    store_block = extract(r"适用店铺\s*店铺范围[:：]\s*([\s\S]*?)\s*可见范围", "适用店铺")
    stores = tuple(s for s in KNOWN_STORES if s in store_block)
    if not stores or "以下指定店铺" not in store_block:
        raise CollectionError("店铺范围契约尚未识别，不能推断活动适用店铺")
    try:
        return Activity(activity_id, name, status, parse_source_datetime(pair[1]),
                        parse_source_datetime(pair[2]), label, stores)
    except ReviewError as exc:
        raise CollectionError(str(exc)) from exc


@dataclass(frozen=True)
class EndDateRevision:
    activity_id: str
    original_end: str
    effective_end: str

    def __post_init__(self):
        if (not isinstance(self.activity_id,str) or not DETAIL_ID.fullmatch(self.activity_id)
                or not isinstance(self.original_end,str) or not isinstance(self.effective_end,str)):
            raise CollectionError('活动结束时间修改字段无效')


def parse_list_rows(headers: list[str], rows: list[list[str]],
                    end_date_revisions: list[EndDateRevision] | None = None) -> list[dict]:
    names = [re.sub(r"\s+", "", h) for h in headers]
    required = ("促销ID", "状态", "开始时间", "结束时间", "促销名称", "促销类型", "商品范围")
    if any(names.count(name) != 1 for name in required):
        raise CollectionError("促销列表字段发生变化")
    revisions = end_date_revisions or []
    revisions_by_id = {r.activity_id:r for r in revisions}
    if len(revisions_by_id) != len(revisions):
        raise CollectionError('活动结束时间修改信息重复')
    output = []
    for row in rows:
        if len(row) != len(names):
            raise CollectionError("促销列表行字段不完整")
        values = {name: row[names.index(name)].strip() for name in required}
        status = values["状态"].replace("●", "").strip()
        activity_id = values["促销ID"]
        if not DETAIL_ID.fullmatch(activity_id) or status not in KNOWN_STATUSES:
            raise CollectionError("促销列表活动 ID 或状态无法识别")
        revision = revisions_by_id.get(activity_id)
        end_text = values['结束时间']
        original_end = None
        if revision:
            if ' '.join(end_text.split()) != ' '.join((revision.original_end+' '+revision.effective_end).split()):
                raise CollectionError(f'活动 {activity_id} 结束时间原值与现值结构不一致')
            original_end = parse_source_datetime(revision.original_end).isoformat()
            end_text = revision.effective_end
        try:
            end = parse_source_datetime(end_text).isoformat()
            start = parse_source_datetime(values['开始时间']).isoformat()
        except CollectionError as exc:
            raise CollectionError(f'活动 {activity_id}（{status}）开始或结束时间无法识别') from exc
        item = {"activity_id": activity_id, "name": values["促销名称"], "status": status,
                "start": start, "end": end,
                "type": values["促销类型"], "product_scope": values["商品范围"]}
        if original_end is not None:
            item['original_end'] = original_end
        output.append(item)
    if not set(revisions_by_id).issubset({r['activity_id'] for r in output}):
        raise CollectionError('结束时间修改信息与活动行不对应')
    return output


def parse_list_snapshot(snapshot: dict) -> list[dict]:
    try:
        revisions = [EndDateRevision(r['activity_id'],r['original_end'],r['effective_end'])
                     for r in snapshot.get('end_date_revisions', [])]
    except (KeyError, TypeError) as exc:
        raise CollectionError('活动结束时间修改字段不完整') from exc
    return parse_list_rows(snapshot['headers'], snapshot['rows'], revisions)


def apply_list_validity(activity: Activity, record: dict) -> Activity:
    """Detail keeps the original period; an explicitly revised list end is effective."""
    original_end = record.get('original_end', record['end'])
    if (activity.activity_id != record['activity_id'] or activity.start.isoformat() != record['start']
            or activity.end.isoformat() != original_end):
        raise CollectionError('活动列表原有效期与详情不一致')
    try:
        return replace(activity, end=datetime.fromisoformat(record['end']))
    except (ValueError, ReviewError) as exc:
        raise CollectionError('活动修改后的有效日期无效') from exc


@dataclass
class PageAccumulator:
    total: int | None = None
    count: int = 0
    evidence: list[dict] = field(default_factory=list)
    fingerprints: set[str] = field(default_factory=set)

    def add(self, number: int, total: int, keys: list[str]) -> None:
        if number != len(self.evidence)+1 or total < 0:
            raise CollectionError("分页跳号或总数无效")
        if self.total is not None and total != self.total:
            raise CollectionError("采集期间总数变化，请重新发起复核")
        if not keys and not (number == 1 and total == 0):
            raise CollectionError("未读取到预期分页记录")
        fingerprint = sha256("\0".join(keys).encode()).hexdigest()
        if fingerprint in self.fingerprints:
            raise CollectionError("读取到重复分页，不能确认完整性")
        if self.count+len(keys) > total:
            raise CollectionError("采集记录数超过页面总数")
        self.total = total
        self.count += len(keys)
        self.fingerprints.add(fingerprint)
        self.evidence.append({"page": number, "row_count": len(keys), "source_total": total,
                              "fingerprint": fingerprint})

    def finish(self) -> int:
        if self.total is None or self.count != self.total:
            raise CollectionError("分页未全部完成，不能给出一致或无冲突结论")
        return self.count


# Read the store and the requested data in one synchronous browser evaluation.
SCOPED_DOM = """([root, expectedStore]) => {
 const selected=document.querySelectorAll('.unex-org-select .ant-select-selection-selected-value');
 if(selected.length!==1 || selected[0].innerText.trim()!==expectedStore)return null;
"""

DETAIL_JS = SCOPED_DOM + "return document.querySelector(root)?.innerText ?? null;}"
# A hidden pager can retain the previous store's count while the visible table updates.
PAGER_JS = """
 const pagers=Array.from(e.querySelectorAll('.ant-pagination')).filter(p=>p.getClientRects().length && getComputedStyle(p).visibility==='visible');
 const pagination=pagers.length===1 ? pagers[0] : null;
"""
SNAPSHOT_JS = SCOPED_DOM + """
 const e=document.querySelector(root); if(!e)return null;
""" + PAGER_JS + """
 const total=pagination?.innerText.match(/共\\s*(\\d+)\\s*条/);
 const headers=Array.from(e.querySelectorAll('th')).map(x=>x.innerText.trim());
 const tableRows=Array.from(e.querySelectorAll('tr.ant-table-row'));
 const rows=tableRows.map(r=>Array.from(r.querySelectorAll('td')).map(c=>c.innerText.trim()));
 const endIndex=headers.findIndex(h=>h.replace(/\\s+/g,'')==='结束时间');
 const end_date_revisions=[];
 if(endIndex>=0)for(const row of tableRows){
  const cell=row.querySelectorAll('td')[endIndex];const parts=cell?Array.from(cell.children):[];
  if(parts.length===2 && parts.every(p=>p.tagName==='P') &&
     getComputedStyle(parts[0]).textDecorationLine.includes('line-through') &&
     !getComputedStyle(parts[1]).textDecorationLine.includes('line-through')){
   end_date_revisions.push({activity_id:row.getAttribute('data-row-key'),
    original_end:parts[0].innerText.trim(),effective_end:parts[1].innerText.trim()});
  }
 }
 return {headers,rows,end_date_revisions,
 total:total?Number(total[1]):null,page:Number(pagination?.querySelector('.ant-pagination-item-active')?.innerText||1),
 loading:!!e.querySelector('.ant-spin-spinning')};
}"""


class PioneerBrowser:
    """One worker thread owns Playwright and the dedicated profile for its lifetime."""

    def __init__(self, profile: Path, page_timeout: int = 30, *, enable_daily_downloads: bool = False):
        self.profile = profile
        self.page_timeout = page_timeout
        self.context = None
        self._waiting_login_page = None
        self.playwright = None
        self.owner_file = None
        self.deadline = float("inf")
        self.evidence: list[dict] = []
        self.failed_launch = False
        self.context_closed = Event()
        self.stopping = Event()
        self.stage = "idle"
        self.brand = "ANF"
        self.store = STORE_NAME
        self.product_progress: dict = {}
        self.enable_daily_downloads = enable_daily_downloads
        self._daily_download_page = None
        self._daily_download_claimed = False

    def _attach_download_guard(self, page):
        page.on('download', lambda download: self._guard_download(page, download))

    def _guard_download(self, page, download):
        if self.enable_daily_downloads and page is self._daily_download_page and not self._daily_download_claimed:
            self._daily_download_claimed = True
            return
        download.cancel()
        self.evidence.append({'kind': 'unrequested_download_blocked'})

    @contextmanager
    def daily_download_scope(self, page):
        if not self.enable_daily_downloads or self._daily_download_page is not None:
            raise CollectionError('当前操作不允许下载文件')
        self._daily_download_page, self._daily_download_claimed = page, False
        try:
            yield
        finally:
            self._daily_download_page, self._daily_download_claimed = None, False

    def set_brand(self, brand: str):
        self.store = store_for_brand(brand)
        self.brand = brand

    def collect_daily_trade(self, brand, payment_date, output_dir, progress, on_file=None, *, as_of=None, include_refunds=True):
        from .daily_pioneer import collect_daily_trade
        try:
            return collect_daily_trade(self, brand, payment_date, output_dir, progress, on_file, as_of=as_of, include_refunds=include_refunds)
        except PlaywrightError as exc:
            raise CollectionError(f'日报后台操作未完成（{self.stage}），请检查专用Chrome；未自动重新导出') from exc

    def _acquire_profile(self):
        if self.owner_file is not None:
            return
        import msvcrt
        self.profile.parent.mkdir(parents=True, exist_ok=True)
        owner = (self.profile.parent / (self.profile.name+".anf-owner.lock")).open("a+b")
        try:
            if owner.tell() == 0:
                owner.write(b"0"); owner.flush()
            owner.seek(0)
            msvcrt.locking(owner.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            owner.close()
            raise CollectionError("专用 Profile 已被另一个 ANF 实例占用") from exc
        self.owner_file = owner

    def _check(self):
        if self.stopping.is_set():
            raise CollectionError("应用正在关闭，采集未完成")
        remaining = self.deadline-monotonic()
        if remaining <= 0:
            raise CollectionError("完整任务超过 15 分钟期限；保留已完成结果")
        if self.context:
            self.context.set_default_timeout(min(self.page_timeout, remaining)*1000)

    def _allowed(self, page):
        if urlsplit(page.url).hostname != "pioneer.baozun.com":
            raise LoginRequired("请在专用浏览器完成登录，再点击连接后台或重新复核")

    def _page(self):
        self._check()
        if self.failed_launch:
            raise CollectionError("上次浏览器启动失败，请确认专用浏览器已关闭后重启应用")
        if self.context is None:
            self._acquire_profile()
            if self.playwright is None:
                self.playwright = sync_playwright().start()
            try:
                self.context_closed.clear()
                self.context = self.playwright.chromium.launch_persistent_context(
                    str(self.profile), channel="chrome", headless=False, accept_downloads=self.enable_daily_downloads,
                    timeout=self.page_timeout*1000)
                self.context.on('close', self._context_did_close)
                if self.enable_daily_downloads:
                    self.context.on('page', self._attach_download_guard)
                    for existing_page in self.context.pages:
                        self._attach_download_guard(existing_page)
            except PlaywrightError as exc:
                self.failed_launch = True
                raise CollectionError("专用 Chrome 启动失败；未确认关闭前禁止复用 Profile") from exc
        for page in self.context.pages:
            if not page.is_closed() and urlsplit(page.url).hostname == "pioneer.baozun.com":
                return page
        pages = [p for p in self.context.pages if not p.is_closed()]
        return pages[0] if pages else self.context.new_page()

    def _context_did_close(self, context):
        if context is self.context:
            self.context_closed.set()

    def _closed_context_confirmed(self) -> bool:
        if self.context is None:
            return False
        browser = self.context.browser
        return self.context_closed.is_set() or (browser is not None and not browser.is_connected())

    def connect(self) -> dict:
        self.deadline = monotonic()+60
        if self._waiting_login_page is not None:
            login_page, self._waiting_login_page = self._waiting_login_page, None
            try:
                return self._connect_once(login_page)
            except PlaywrightError as exc:
                raise CollectionError('登录后的商家页面未就绪；请检查专用 Chrome 后再次连接后台') from exc
        # Only an explicit connect action may reopen a confirmed closed browser.
        # Keep the profile lock and driver: one writer, no credential copies or task replay.
        if self._closed_context_confirmed():
            self.context = None
        for attempt in range(2):
            self.stage = '启动或复用专用 Chrome'
            try:
                return self._connect_once()
            except PlaywrightError as exc:
                # The close event may arrive while a command is running. Do not infer closure from a timeout.
                if self._closed_context_confirmed():
                    self.context = None
                    if attempt == 0:
                        continue
                    raise CollectionError('专用 Chrome 再次关闭；已停止重连，请再次点击连接后台') from exc
                if self.context is not None:
                    for page in self.context.pages:
                        if not page.is_closed() and urlsplit(page.url).hostname == 'account-dop.baozun.com':
                            return self._wait_for_login(page)
                description = '超时' if isinstance(exc, PlaywrightTimeout) else '未完成'
                raise CollectionError(f'连接后台{description}（{self.stage}），请检查专用 Chrome 中的实际页面') from exc

    def _wait_for_login(self, page):
        self._waiting_login_page = page
        return {"status": "WAITING_FOR_OPERATOR", "message": "请在专用 Chrome 手动登录，然后再次点击连接后台"}

    def _resume_login_page(self, login_page):
        if self.context is not login_page.context or self._closed_context_confirmed():
            raise CollectionError('专用 Chrome 已关闭；请再次点击连接后台')
        self._check()
        if not login_page.is_closed():
            # A sync browser call dispatches pending navigation, tab and close events.
            try:
                login_page.title()
            except PlaywrightError:
                if not login_page.is_closed():
                    raise
        if self._closed_context_confirmed():
            raise CollectionError('专用 Chrome 已关闭；请再次点击连接后台')
        for tab in self.context.pages:
            if not tab.is_closed() and urlsplit(tab.url).hostname == 'pioneer.baozun.com':
                return tab
        if not login_page.is_closed() and urlsplit(login_page.url).hostname == 'account-dop.baozun.com':
            return login_page
        raise CollectionError('未找到商家页面；请检查专用 Chrome 后再次连接后台')

    def _connect_once(self, login_page=None) -> dict:
        page = self._page() if login_page is None else self._resume_login_page(login_page)
        if urlsplit(page.url).hostname == "account-dop.baozun.com":
            return self._wait_for_login(page)
        self.stage = '打开促销列表'
        page.goto(LIST_URL, wait_until="domcontentloaded")
        if urlsplit(page.url).hostname == 'account-dop.baozun.com':
            return self._wait_for_login(page)
        try:
            self._ensure_store(page)
            self.stage = '等待活动列表'
            page.locator('main .ant-pagination:visible').wait_for(state="visible")
            self._assert_store(page)
        except (PlaywrightTimeout, LoginRequired):
            if urlsplit(page.url).hostname == "account-dop.baozun.com":
                return self._wait_for_login(page)
            raise CollectionError(f'后台列表未就绪（{self.stage}），请检查专用 Chrome 中的实际页面')
        return {"status": "CONNECTED", "brand": self.brand, "store": self.store, "message": f"PW 已连接 {self.brand} 后台"}

    def begin(self, timeout_seconds: int = 900):
        self.deadline = monotonic()+timeout_seconds
        self.evidence = []
        self.product_progress = {}

    def _assert_store(self, page):
        self.stage = '核对当前后台店铺'
        self._allowed(page)
        selected = page.locator('.unex-org-select .ant-select-selection-selected-value').inner_text().strip()
        if selected != self.store:
            raise CollectionError(f"当前店铺不是 {self.store}，无法核对所选品牌")

    def _ensure_store(self, page):
        self.stage = '读取当前后台店铺'
        self._allowed(page)
        selected = page.locator('.unex-org-select .ant-select-selection-selected-value').inner_text().strip()
        if selected != self.store:
            self.stage = '选择任务指定店铺'
            page.locator('.unex-org-select [role="combobox"]').click()
            page.get_by_role('option').filter(has_text=self.store).click()
            self.stage = '等待后台选中任务指定店铺'
            page.wait_for_function("store=>document.querySelector('.unex-org-select .ant-select-selection-selected-value')?.innerText.trim()===store", arg=self.store)
            # Reload after the read-only shop-context switch so cached rows cannot leak across shops.
            self.stage = '重新加载切店后的促销列表'
            page.goto(LIST_URL, wait_until='domcontentloaded')
        self._assert_store(page)

    def _navigate_list(self):
        self.stage = '打开促销列表'
        page = self._page()
        page.goto(LIST_URL, wait_until="domcontentloaded")
        try:
            self._ensure_store(page)
            self.stage = '等待活动列表'
            page.locator('main .ant-pagination:visible').wait_for(state="visible")
        except PlaywrightTimeout:
            self._allowed(page)
            raise CollectionError(f"活动列表加载超时（{self.stage}），未重试")
        self._assert_store(page)
        return page

    def _scoped_dom(self, page, script, root):
        self._allowed(page)
        value = page.evaluate(script, [root, self.store])
        self._allowed(page)
        if value is None:
            raise CollectionError("店铺或数据区域已变化，本次采集已停止")
        return value

    def _snapshot(self, page, root: str, expected_page: int | None = 1, previous: list | None = None,
                  *, expected_total: int | None = None) -> dict:
        self._check()
        target = '当前页' if expected_page is None else f'第 {expected_page} 页'
        self.stage = f"等待 {root} {target}"
        self._allowed(page)
        try:
            page.wait_for_function("""args => {const [root,n,prev,count]=args;const e=document.querySelector(root);if(!e)return false;
         """ + PAGER_JS + """
         const total=pagination?.innerText.match(/共\\s*(\\d+)\\s*条/);
         const rows=Array.from(e.querySelectorAll('tr.ant-table-row')).map(r=>Array.from(r.querySelectorAll('td')).map(c=>c.innerText.trim()));
         const active=Number(pagination?.querySelector('.ant-pagination-item-active')?.innerText||1);
         return !!total && (count===null||Number(total[1])===count) && Number.isSafeInteger(active) && active>0 && (n===null||active===n) &&
          !e.querySelector('.ant-spin-spinning') && rows.length<=Number(total[1]) &&
          (rows.length>0||Number(total[1])===0) && (prev===null||JSON.stringify(rows)!==JSON.stringify(prev));
        }""", arg=[root, expected_page, previous, expected_total])
        except PlaywrightTimeout as exc:
            self._allowed(page)
            observed = self._scoped_dom(page, SNAPSHOT_JS, root)
            self.evidence.append({"kind": "page_timeout", "expected_page": expected_page,
                                  "observed_page": observed['page'] if observed else None,
                                  "source_total": observed['total'] if observed else None,
                                  "row_count": len(observed['rows']) if observed else 0})
            if observed['total'] is not None and len(observed['rows']) > observed['total']:
                raise CollectionError(f"{target}记录数与分页总数持续不符，核对未完成，请检查后台列表后重新采集") from exc
            raise CollectionError(f"分页等待超时：预期{target}；未重试，已保留页级证据") from exc
        snapshot = self._scoped_dom(page, SNAPSHOT_JS, root)
        if (snapshot['loading'] or type(snapshot['page']) is not int or snapshot['page'] < 1
                or (expected_page is not None and snapshot['page'] != expected_page)
                or (expected_total is not None and snapshot['total'] != expected_total)
                or type(snapshot['total']) is not int or len(snapshot['rows']) > snapshot['total']
                or (not snapshot['rows'] and snapshot['total'] != 0) or snapshot['rows'] == previous):
            raise CollectionError("当前页已变化，本次采集已停止")
        return snapshot

    def _set_page_size(self, page, root: str):
        scope = page.locator(root)
        changer = scope.locator('.ant-pagination:visible .ant-pagination-options-size-changer')
        if changer.count() != 1:
            raise CollectionError("分页大小控件无法唯一定位")
        current=100 if re.search(r'(?<!\d)100(?!\d)',changer.inner_text()) else None
        selected=current
        if current!=100:
            changer.click()
            options=page.get_by_role('option')
            options.first.wait_for(state='visible')
            labels=[v.strip() for v in options.all_text_contents()]
            selected=100 if '每页100条' in labels else 50 if '每页50条' in labels else None
            if selected is None:raise CollectionError('后台未提供可识别的100条或50条分页选项')
            page.get_by_role('option', name=f'每页{selected}条', exact=True).click()
            page.wait_for_function("""args=>{const [root,size]=args;const e=document.querySelector(root);if(!e)return false;""" + PAGER_JS + """
             const total=pagination?.innerText.match(/共\\s*(\\d+)\\s*条/);return !!total &&
             e.querySelectorAll('tr.ant-table-row').length===Math.min(size,Number(total[1])) && !e.querySelector('.ant-spin-spinning');}""", arg=[root,selected])
        self.evidence.append({'kind':'page_size','root':root,'requested':100,'selected':selected,'fallback':selected!=100})

    def collect_activities(self, progress=lambda message: None) -> list[dict]:
        page = self._navigate_list()
        self._snapshot(page, 'main')
        self._set_page_size(page, 'main')
        pages, output, number = PageAccumulator(), [], 1
        while True:
            snap = self._snapshot(page, 'main', number)
            rows = parse_list_snapshot(snap)
            pages.add(number, snap['total'], [r['activity_id'] for r in rows])
            output.extend(rows)
            progress(f"读取活动列表：{pages.count}/{pages.total}")
            next_button = page.locator('main .ant-pagination:visible .ant-pagination-next')
            if 'ant-pagination-disabled' in (next_button.get_attribute('class') or ''):
                break
            if pages.count >= pages.total:
                raise CollectionError("活动列表分页末尾状态与总数不一致")
            next_button.click()
            number += 1
            self._snapshot(page, 'main', number, snap['rows'])
        pages.finish()
        if len({r['activity_id'] for r in output}) != len(output):
            raise CollectionError("活动列表含重复 ID")
        self.evidence.append({"kind": "activity_list", "pages": pages.evidence, "total": pages.total})
        return output

    def read_activity(self, activity_id: str, expected: dict | None = None) -> tuple[Activity, object]:
        if not DETAIL_ID.fullmatch(activity_id):
            raise ReviewError("活动 ID 格式应为 P 后接数字")
        page = self._navigate_list()
        # The pager can appear while the initial list request is still loading.
        self._snapshot(page, 'main', expected_page=None)
        self.stage = '填写促销ID查询条件'
        form_item = page.locator('main form .ant-form-item').filter(has=page.get_by_text('促销ID：', exact=True))
        form_item.locator('input').fill(activity_id)
        self.stage = '提交促销ID查询'
        page.get_by_role('button', name='查 询', exact=True).click()
        self.stage = '等待目标促销ID的唯一查询结果'
        page.wait_for_function("""key=>{const e=document.querySelector('main');const rows=e?.querySelectorAll('tr.ant-table-row');
         return rows?.length===1 && rows[0].getAttribute('data-row-key')===key && !e.querySelector('.ant-spin-spinning');}""", arg=activity_id)
        snap = self._snapshot(page, 'main', expected_total=1)
        rows = parse_list_snapshot(snap)
        if len(rows) != 1 or rows[0]['activity_id'] != activity_id or snap['total'] != 1:
            raise CollectionError("未找到唯一匹配的活动")
        record = rows[0]
        if expected and any(record.get(k) != expected.get(k) for k in ('status', 'start', 'end', 'original_end')):
            raise CollectionError("活动状态或时间在采集期间变化")
        self.stage = '打开匹配的促销详情'
        page.locator('main tr.ant-table-row').get_by_text('查看', exact=True).click()
        self.stage = '等待促销详情标题'
        page.get_by_text('促销详情', exact=True).last.wait_for(state='visible')
        self.stage = '等待详情中的展示标签及促销ID'
        page.wait_for_function("key=>{const t=document.querySelector('main')?.innerText||'';return t.includes('展示标签：')&&t.includes(key);}", arg=activity_id)
        self.stage = '读取促销详情字段'
        source_activity = parse_detail_text(self._scoped_dom(page, DETAIL_JS, 'main'), activity_id, record['status'])
        activity = apply_list_validity(source_activity, record)
        self.evidence.append({"kind": "activity_detail", **source_activity.public()})
        if 'original_end' in record:
            self.evidence.append({'kind':'activity_end_revision','activity_id':activity_id,
                                  'original_end':record['original_end'],'effective_end':record['end']})
        return activity, page

    def _open_product_scope(self, activity_id: str):
        activity, page = self.read_activity(activity_id)
        if self.store not in activity.stores:
            raise CollectionError(f"所选活动不适用于 {self.store}")
        if page.get_by_text('查看已选分类', exact=True).count() != 1:
            raise CollectionError("当前商品范围不是已验证的指定分类契约，不能假定读取成功")
        page.get_by_text('查看已选分类', exact=True).click()
        return activity,page

    def _product_response_matches(self, response, size: int | None = None):
        if response.url!=PRODUCT_SEARCH_URL or response.request.method!='POST':return False
        try:
            payload=response.request.post_data_json
            return (isinstance(payload,dict) and payload.get('offset')==0
                    and payload.get('storeCode')==[PRODUCT_STORE_CODES[self.brand]]
                    and (size is None or payload.get('size')==size))
        except (ValueError,TypeError):return False

    def _read_preview_query(self, response):
        if response.status==401 or 300<=response.status<400:raise LoginRequired('商品数据查询登录失效，请手动登录')
        if response.status!=200:raise CollectionError(f'商品预览查询HTTP {response.status}，未重试')
        payload=validate_product_search_query(response.request.post_data_json,self.brand)
        try:data=response.json()
        except ValueError as exc:raise CollectionError('商品预览响应不是有效JSON') from exc
        return payload,data

    def _preview_product_query(self, page, size: int | None = None):
        self._check();self.stage='观察当前活动商品预览查询'
        try:
            with page.expect_response(lambda r:self._product_response_matches(r,size)) as pending:
                page.get_by_role('dialog').get_by_role('button',name='预览筛选结果',exact=True).click()
            return self._read_preview_query(pending.value)
        except PlaywrightTimeout as exc:
            self._allowed(page)
            raise CollectionError('未观察到已验证的商品查询请求，未启用数据查询；可手动使用兼容翻页') from exc

    def _prepare_product_query(self, activity_id: str):
        activity,page=self._open_product_scope(activity_id)
        payload,data=self._preview_product_query(page)
        preview_scope = product_scope_sha256(payload)
        self._snapshot(page,'[role="dialog"]')
        if payload['size']!=100:
            with page.expect_response(lambda r:self._product_response_matches(r,100)) as pending:
                self._set_page_size(page,'[role="dialog"]')
            payload,data=self._read_preview_query(pending.value)
            if product_scope_sha256(payload) != preview_scope:
                raise CollectionError('调整分页后商品查询范围变化，请重新采集')
        snap=self._snapshot(page,'[role="dialog"]')
        total,codes=parse_product_search_response(data,0,100,allow_full=True)
        dom=[]
        for row in snap['rows']:
            match=re.search(r'SPU编码:\s*(\S+)',row[0]) if row else None
            if not match:raise CollectionError('预览缺少完整SPU编码，无法验证查询范围')
            dom.append(match[1])
        if total!=snap['total'] or codes[:len(dom)]!=dom or len(dom)!=min(total,100):
            raise CollectionError('商品查询与当前活动预览范围不一致，已停止')
        self.evidence.append({'kind':'product_query_contract','activity_id':activity_id,'store':self.store,
                              'source':'DATA_QUERY','scope_sha256':product_scope_sha256(payload),
                              'scope':{key:value for key,value in payload.items() if key not in ('offset','size')},
                              'return_fields':['spuCode'],
                              'dom_sample_count':len(dom),'total':total,'authentication':'BROWSER_CONTEXT_ONLY'})
        return activity,page,payload,data

    def _request_product_data(self, page, payload: dict, number: int, progress=lambda message:None):
        for attempt in range(3):
            self._check();self.stage=f'数据查询第 {number} 页，第 {attempt+1} 次请求'
            self.product_progress.update(page=number,retry_count=attempt)
            reply = None
            started = monotonic()
            status = None
            try:
                self._assert_store(page)
                if payload.get('storeCode') != [PRODUCT_STORE_CODES[self.brand]]:
                    raise CollectionError('商品查询店铺与采集任务不一致')
                projected=deepcopy(payload);projected['returnFields']=['spuCode']
                reply=page.context.request.post(PRODUCT_SEARCH_URL,data=projected,
                      timeout=min(self.page_timeout,self.deadline-monotonic())*1000,max_redirects=0)
                self._assert_store(page)
                status=reply.status
                if status==401 or 300<=status<400:raise LoginRequired('商品数据查询登录失效，请手动登录后新建任务')
                if status in (502,503,504):
                    reason = '服务暂不可用'
                elif status!=200:raise CollectionError(f'商品数据查询HTTP {status}；未重试')
                else:
                    try:return reply.json(),attempt
                    except ValueError as exc:raise CollectionError('商品数据响应不是有效JSON，未重试') from exc
            except PlaywrightError as exc:
                if self._closed_context_confirmed():raise CollectionError('专用浏览器已关闭，未重新采集') from exc
                text=str(exc).lower()
                transient=isinstance(exc,PlaywrightTimeout) or any(s in text for s in ('econnreset','econnrefused','etimedout','epipe','socket hang up'))
                if not transient:raise CollectionError('商品查询传输失败，未自动重试') from exc
                reason = '请求超时' if isinstance(exc, PlaywrightTimeout) or 'etimedout' in text else '网络连接中断'
            finally:
                if reply is not None:reply.dispose()
            self.evidence.append({'kind':'product_query_failure', 'page':number, 'attempt':attempt+1,
                                  'reason':reason, 'status':status,
                                  'elapsed_ms':round((monotonic()-started)*1000)})
            if attempt==2:
                raise CollectionError(f'商品数据查询第{number}页{reason}，已重试2次，商品未核实')
            delay=PRODUCT_RETRY_DELAYS[attempt]
            if self.deadline-monotonic()<=delay:raise CollectionError('任务剩余时间不足，未继续重试')
            self.evidence.append({'kind':'product_query_retry','page':number,'retry':attempt+1,'delay_seconds':delay})
            progress(f'数据查询第{number}页暂时失败，等待{delay}秒后重试{attempt+1}次（最多2次）')
            if self.stopping.wait(delay):raise CollectionError('应用正在关闭，已停止重试')

    def _verify_product_query(self, page, payload: dict, total: int, codes: list[str]):
        self._check()
        self._assert_store(page)
        fresh,data=self._preview_product_query(page,100)
        self._assert_store(page)
        observed,first=parse_product_search_response(data,0,100,allow_full=True)
        if product_scope_sha256(fresh)!=product_scope_sha256(payload) or observed!=total or first[:100]!=codes[:100]:
            raise CollectionError('商品采集首尾查询范围、总数或首页内容变化')
        if len(first)==total:
            if first!=codes:raise CollectionError('商品完整响应复查发现内容变化')
            return
        last_offset=((total-1)//100)*100 if total else 0
        last=deepcopy(payload);last.update(offset=last_offset,size=100)
        data,_=self._request_product_data(page,last,last_offset//100+1)
        observed,tail=parse_product_search_response(data,last_offset,100)
        if observed!=total or tail!=codes[last_offset:]:raise CollectionError('商品采集末页复查发现数据变化')

    def collect_products(self, activity_id: str, progress=lambda message:None, product_source: str='DATA_QUERY', on_page=None) -> tuple[Activity,list[str]]:
        if product_source not in ('DATA_QUERY','PAGE'):raise ReviewError('商品采集方式无效')
        self.product_progress={'source':product_source,'page':1,'completed':0,'total':None,'retry_count':0}
        if product_source=='PAGE':return self._collect_products_page(activity_id,progress,on_page)
        activity,page,payload,initial=self._prepare_product_query(activity_id)
        initial_total,initial_codes=parse_product_search_response(initial,0,100,allow_full=True)
        scope=product_scope_sha256(payload);pages=PageAccumulator();codes=[];number=1
        evidence={'kind':'products','source':'DATA_QUERY','activity_id':activity_id,'status':'IN_PROGRESS',
                  'pages':pages.evidence,'scope_sha256':scope,'return_fields':['spuCode'],'end_check':'NOT_RUN'}
        self.evidence.append(evidence)
        while True:
            if number == 1:
                # The preview was already checked against the visible store, scope and first page.
                total, items, retries = initial_total, initial_codes, 0
            else:
                request = dict(payload, offset=len(codes), size=100)
                data,retries=self._request_product_data(page,request,number,progress)
                total,items=parse_product_search_response(data,len(codes),100)
                if total != initial_total:
                    raise CollectionError('商品查询与采集开始时的预览发生变化')
            pages.add(number,total,items)
            record=ProductPage(number,total,tuple(items),'DATA_QUERY',scope,retries,datetime.now(SHANGHAI).isoformat(),activity_id,self.store)
            if on_page:on_page(record)
            codes.extend(items)
            self.product_progress.update(page=number,completed=len(codes),total=total,retry_count=retries)
            progress(f'数据查询活动商品：{len(codes)}/{total}')
            if len(codes)==total:break
            number+=1
        pages.finish()
        progress('商品已全部读取，正在复核查询范围、总数和首尾页')
        try:
            self._verify_product_query(page,payload,pages.total,codes)
        except (CollectionError, PlaywrightError):
            evidence.update(status='UNKNOWN', end_check='UNKNOWN')
            raise
        evidence.update(status='COMPLETE',total=pages.total,end_check='PASS')
        page.get_by_role('dialog').get_by_role('button',name='关 闭',exact=True).click()
        return activity,codes

    def _collect_products_page(self, activity_id: str, progress, on_page):
        activity,page=self._open_product_scope(activity_id)
        dialog = page.get_by_role('dialog')
        dialog.get_by_role('button', name='预览筛选结果', exact=True).click()
        self._snapshot(page, '[role="dialog"]')
        self._set_page_size(page, '[role="dialog"]')
        pages, codes, number = PageAccumulator(), [], 1
        previous = None
        product_evidence = {"kind": "products", "source":"PAGE", "activity_id": activity_id, "status": "IN_PROGRESS",
                            "pages": pages.evidence, "end_check": "NOT_RUN"}
        self.evidence.append(product_evidence)
        while True:
            self.product_progress.update(page=number)
            snap = self._snapshot(page, '[role="dialog"]', number, previous)
            page_codes = _page_product_codes(snap)
            pages.add(number, snap['total'], page_codes)
            if on_page:on_page(ProductPage(number,snap['total'],tuple(page_codes),'PAGE','',0,
                                          datetime.now(SHANGHAI).isoformat(),activity_id,self.store))
            codes.extend(page_codes)
            self.product_progress.update(completed=len(codes),total=pages.total,retry_count=0)
            progress(f"读取活动商品：{pages.count}/{pages.total}")
            next_button = dialog.locator('.ant-pagination:visible .ant-pagination-next')
            if 'ant-pagination-disabled' in (next_button.get_attribute('class') or ''):
                break
            if pages.count >= pages.total:
                raise CollectionError("商品分页末尾状态与总数不一致")
            next_button.click()
            number += 1
            previous = snap['rows']
        pages.finish()
        # Re-preview with the same page-size policy, then actually reread the
        # last captured page. Equal total/first-page rows cannot prove its data.
        last_page = number
        progress('商品已全部读取，正在复核总数和首尾页')
        try:
            dialog.get_by_role('button', name='预览筛选结果', exact=True).click()
            self._snapshot(page, '[role="dialog"]')
            self._set_page_size(page, '[role="dialog"]')
            verify = self._snapshot(page, '[role="dialog"]', 1)
            first_codes = _page_product_codes(verify)
            if verify['total'] != pages.total or first_codes != codes[:pages.evidence[0]['row_count']]:
                raise CollectionError('采集首尾校验发现商品范围变化')
            # Use only an unambiguous, visible numbered link. Some pagers expose only “next”.
            tail = dialog.locator(f'.ant-pagination:visible .ant-pagination-item-{last_page}') if last_page > 2 else None
            jump = tail is not None and tail.count() == 1 and tail.is_visible() and tail.inner_text().strip() == str(last_page)
            for number in ([last_page] if jump else range(2, last_page + 1)):
                next_button = dialog.locator('.ant-pagination:visible .ant-pagination-next')
                if 'ant-pagination-disabled' in (next_button.get_attribute('class') or ''):
                    raise CollectionError('商品末页复查分页提前结束')
                (tail if jump else next_button).click()
                verify = self._snapshot(page, '[role="dialog"]', number, verify['rows'])
                if verify['total'] != pages.total:
                    raise CollectionError('商品末页复查发现总数变化')
            last_codes = _page_product_codes(verify)
            if (last_codes != codes[len(codes)-pages.evidence[-1]['row_count']:]
                    or 'ant-pagination-disabled' not in (dialog.locator('.ant-pagination:visible .ant-pagination-next').get_attribute('class') or '')):
                raise CollectionError('商品采集末页复查发现数据或分页状态变化')
        except (CollectionError, PlaywrightError):
            product_evidence.update(status='UNKNOWN', end_check='UNKNOWN')
            raise
        product_evidence.update(status="COMPLETE", total=pages.total, end_check="PASS")
        dialog.get_by_role('button', name='关 闭', exact=True).click()
        return activity, codes

    def close_review_control(self):
        self.close()
        if self.failed_launch:
            raise CollectionError('P4_STOP_NOT_CONFIRMED')

    def close(self):
        if self.context is not None:
            self.context.close()
            self.context = None
        if self.playwright is not None:
            self.playwright.stop()
            self.playwright = None
        if self.owner_file is not None:
            self.owner_file.close()
            self.owner_file = None

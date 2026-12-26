export const INNO_ORIGIN = 'https://innoadmin.innourl.cn';
export const INNO_IMAGE_ORIGIN = 'https://innoimage.innourl.cn';
export const MERCHANT_SUBJECT = '三星法绅';
export const EXPECTED_SHOP = Object.freeze({
  internal_scope: 'sit-rapido-review', code: 'GG01', native_id: '19507', name: '微信小程序RD BP',
});

export const COUPON_PATH = '/inno/bonus.php';
export const PROMOTION_PATH = '/inno/promotion_rule.php';
export const COUPON_FILTERS = [
  'sort_by', 'sort_order', 'from', 'send_type', 'lost', 'date', 'give_type', 'keyword', 'showtype', 'page_size',
];
export const validCouponId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
export const validMerchantId = id => typeof id === 'string' && /^[1-9]\d{0,18}$/.test(id);

export class InnoError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function requireCapture(ok, code = 'INCOMPLETE_CAPTURE', message = '商家数据不完整，请核对原任务后重新取数。') {
  if (!ok) throw new InnoError(code, message);
}

export function checkPagination(ok) {
  requireCapture(ok, 'PAGINATION_ERROR', '商家列表的页码、数量或内容有变化，请重新取数。');
}

function requireLogin() {
  throw new InnoError('LOGIN_REQUIRED', '请在商家后台重新登录三星法绅后继续原任务。');
}

export function parseHtmlDocument(html) {
  return new DOMParser().parseFromString(html, 'text/html');
}

const loginPage = url => /(?:^|\/|url=\s*['"]?)(?:login|signin)(?:\.php)?(?:[/?#]|$)|[?&]act=login(?:&|$)/i.test(url);

export function verifyMerchantSubject(doc, {fragment = false} = {}) {
  const subjects = doc.querySelectorAll('.login_brand');
  if (loginPage(doc.URL) || doc.querySelector('input[type="password"],input[autocomplete="one-time-code"],' +
      'input[name*="captcha" i],input[id*="captcha" i],input[name="verify_code" i],input[name="verifycode" i],' +
      'input[name="vcode" i],input[name="otp" i],input[name="sms_code" i],input[placeholder*="验证码"]') ||
      [...doc.querySelectorAll('meta[http-equiv="refresh" i]')].some(node => loginPage(node.content)) ||
      (!subjects.length && [...doc.querySelectorAll('script')].some(node =>
        /location(?:\.href\s*=|\s*=|\.replace\()\s*['"](?:[^'"]*\/)?(?:login|signin)\.php\b/i.test(node.textContent))))
    requireLogin();
  // 列表翻页和选品查询只返回局部 HTML。出现主体时仍须核对。
  if (fragment && !subjects.length) return;
  requireCapture(subjects.length === 1 && subjects[0].textContent.trim() === MERCHANT_SUBJECT,
    'IDENTITY_MISMATCH', '请确认商家后台只显示一个登录主体，且为三星法绅。');
  return MERCHANT_SUBJECT;
}

export function isPrivateControl(el) {
  const privateName = /pass|pwd|csrf|token|secret|session|account|user[_-]?(name|id)|login|mobile|phone|e[-_]?mail|captcha|one-time-code|api[_-]?key|手机号|密码|账号|邮箱/i;
  return ['password', 'tel', 'email', 'file'].includes(el.type) || el.autocomplete === 'tel' ||
    privateName.test([el.name, el.id, el.autocomplete, el.placeholder].join(' '));
}

function allowedGet(url) {
  const {pathname, search, searchParams: query} = url;
  if (pathname === '/inno/goods.php') return search === '?act=list';
  if (pathname === PROMOTION_PATH)
    return !search || (query.size === 2 && query.get('act') === 'edit' && validMerchantId(query.get('rule_id')));
  if (pathname !== COUPON_PATH) return false;
  if (query.get('act') === 'edit') return query.size === 2 && validCouponId(query.get('type_id'));
  return new Set(query.keys()).size === query.size &&
    [...query.keys()].every(key => COUPON_FILTERS.includes(key) || key === 'page' || key === 'act') &&
    (!query.has('act') || query.get('act') === 'list') && (!query.has('from') || query.get('from') === 'pre') &&
    (query.has('page') ? validMerchantId(query.get('page')) : search === '?from=pre');
}

// 只接受三种查询的固定参数集，不能由消息或商家页面指定请求方法和地址。
function allowedPost(path, body) {
  const exact = keys => body.size === keys.length && keys.every(key => body.has(key));
  if (path === PROMOTION_PATH + '?act=goods_query')
    return exact(['goods_ids', 'keyword', 'show_select']) && body.get('keyword') === '' && body.get('show_select') === '1';
  if (body.get('act') !== 'query') return false;
  if (path === PROMOTION_PATH + '?is_ajax=1')
    return exact(['act', 'start_date', 'end_date', 'record_count', 'page_size', 'page', 'page_count', 'start', 'init']);
  return path === '/inno/goods.php?is_ajax=1' && body.get('brand_id') === '66' &&
    exact(['act', 'cat_id', 'vcat_id', 'brand_id', 'goods_brand_id', 'is_on_sale', 'sale_type', 'sale_kind',
      'keyword', 'search_type', 'page', 'init']);
}

export async function fetchSameOrigin(path, {fetchImpl = globalThis.fetch, body} = {}) {
  const url = URL.canParse(path, INNO_ORIGIN) ? new URL(path, INNO_ORIGIN) : null;
  const params = body === undefined ? undefined : new URLSearchParams(body);
  requireCapture(url?.origin === INNO_ORIGIN && !url.username && !url.password && !url.hash &&
    (params ? allowedPost(url.pathname + url.search, params) : allowedGet(url)),
    'INVALID_REQUEST', '商家查询范围无效，请核对原任务。');
  const response = await fetchImpl(url.href, {
    method: params ? 'POST' : 'GET', body: params, mode: 'same-origin', credentials: 'same-origin',
    redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
  });
  if (response.status === 401 || response.status === 403 || response.redirected ||
      (response.status >= 300 && response.status < 400) || loginPage(response.url)) requireLogin();
  requireCapture(response.status === 200 && response.url === url.href,
    'MERCHANT_UNAVAILABLE', '未收到预期的商家页面，请核对登录状态后继续原任务。');
  return response;
}

export async function readPage(path, {fetchImpl, parseHtml = parseHtmlDocument}) {
  const response = await fetchSameOrigin(path, {fetchImpl});
  return parseHtml(await response.text(), response.url);
}

export async function readQuery(path, body, {fetchImpl, parseHtml = parseHtmlDocument}) {
  const response = await fetchSameOrigin(path, {fetchImpl, body});
  // 登录过期时，查询也可能收到完整的登录页。
  let data;
  if (response.text) {
    const text = await response.text();
    if (text.trimStart().startsWith('<')) {
      verifyMerchantSubject(parseHtml(text, response.url), {fragment: true});
      requireCapture(false);
    }
    try {
      data = JSON.parse(text);
    } catch {
      throw new InnoError('INCOMPLETE_CAPTURE', '商家查询结果无法识别，请检查后台后重新取数。');
    }
  } else {
    data = await response.json();
  }
  if (data?.error === 401 || data?.error === 403) requireLogin();
  requireCapture(typeof data?.content === 'string');
  const doc = parseHtml(data.content, response.url);
  verifyMerchantSubject(doc, {fragment: true});
  requireCapture(data.error === 0);
  return {doc, data};
}

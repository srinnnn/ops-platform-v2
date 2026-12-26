(() => {
  'use strict';
  const WECHAT_ORIGIN = 'https://store.weixin.qq.com';
  const WECHAT_GOODS_PATH = '/shop/goods/list';
  const WECHAT_ACCOUNT_PATH = '/shop/setting/home';
  const WECHAT_ACCOUNT_URL = WECHAT_ORIGIN + WECHAT_ACCOUNT_PATH;

  function readAccountPage(doc, loc, styleOf, waitForFields = false) {
    if (loc.href !== WECHAT_ACCOUNT_URL) return {error: 'LOGIN'};
    function visible(el) {
      if (!el?.getClientRects().length ||
          el.checkVisibility?.({checkOpacity: true, checkVisibilityCSS: true}) === false) return false;
      for (let node = el; node; node = node.parentElement ?? node.getRootNode?.().host) {
        const style = styleOf(node);
        if (node.hidden || style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility) ||
            style.opacity === '0') return false;
      }
      return true;
    }
    // Preserve inline runs, without joining unrelated blocks or including hidden text.
    function text(el, inlineOnly) {
      if (!visible(el)) return '';
      if (!el.childNodes?.length) return el.innerText ?? el.textContent ?? '';
      return Array.from(el.childNodes, node => {
        if (node.nodeType === 3) return node.textContent;
        if (node.nodeType !== 1) return '';
        if (inlineOnly && !/^(SPAN|B|I|EM|STRONG|U|MARK|FONT|A|SMALL|LABEL)$/.test(node.tagName) &&
            styleOf(node).display !== 'inline') return '\n';
        return text(node, inlineOnly);
      }).join('');
    }
    const roots = [doc], fields = new Map();
    let denied = false, login = false;
    for (const root of roots) {
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) roots.push(el.shadowRoot);
        const notice = text(el, true).replace(/[ \t\u00a0]/g, '');
        if (/(?:操作|请求|访问)(?:过于|太|过)?频繁|稍后再试/.test(notice)) return {error: 'LIMIT'};
        if (/无权限|没有权限|暂无权限|无权访问|拒绝访问|禁止访问|访问受限|安全验证/.test(notice)) denied = true;
        if (/扫码登录|扫码.*登录|请先登录|重新登录|登录(?:状态|态)?已?(?:失效|过期)/.test(notice)) login = true;
      }
    }
    if (denied) return {error: 'ACCESS'};
    if (login) return {error: 'LOGIN'};
    for (const root of roots) {
      for (const row of root.querySelectorAll('tr')) {
        if (!visible(row)) continue;
        const [label, value] = row.cells;
        const key = text(label, false).trim();
        if (!['微信小店ID', '店铺名称'].includes(key) || !visible(value)) continue;
        if (fields.has(key)) return {error: 'SHOP'};
        fields.set(key, text(value, false).trim());
      }
    }
    const id = fields.get('微信小店ID'), name = fields.get('店铺名称');
    if (waitForFields && fields.size < 2) return null;
    if (!/^wx[a-f0-9]{16}$/.test(id) || !name || name.length > 1000) return {error: 'SHOP'};
    return {data: {shop: [{id, name}]}};
  }

  function readBizMagicFromCookie(cookieStr) {
    if (typeof cookieStr !== 'string') return '';
    const field = cookieStr.split(';').map(item => item.trim()).find(item => item.startsWith('biz_magic='));
    if (!field) return '';
    try {
      const value = decodeURIComponent(field.slice('biz_magic='.length));
      return /[\x00-\x1f\x7f\u2028\u2029]/.test(value) ? '' : value.trim();
    } catch { return ''; }
  }

  function parseRetryAfter(header, nowMs = Date.now()) {
    if (typeof header !== 'string') return null;
    const value = header.trim();
    let until;
    if (/^\d+$/.test(value)) {
      until = nowMs + Number(value) * 1000;
    } else {
      // Date.parse alone also accepts invalid delay values such as "1.5" and "-1".
      until = Date.parse(value);
      if (!Number.isFinite(until) || new Date(until).toUTCString() !== value) return null;
    }
    return Number.isSafeInteger(until) && until <= 8640000000000000 && until > nowMs ? until : null;
  }

  function classifyWechatFailure(stage, status, json, error, retryAt = null) {
    const failure = (issue, code = 'ACCESS') => ({code, issue, retryAt});
    if (status === 401) return failure('AUTH', 'LOGIN');
    if (status === 403) return failure('FORBIDDEN');
    if (status === 429) return failure('RATE', 'LIMIT');
    if (status >= 500 && status < 600) return failure('SERVICE');
    if (status && (status < 200 || status >= 300)) return failure('HTTP');
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return failure('TIMEOUT');
    if (error?.name === 'SyntaxError') return failure('FORMAT');
    if (error || !status) return failure('NETWORK');
    const products = stage === 'products';
    const code = products ? json?.ret : json?.code;
    if (!Number.isInteger(code)) return failure('FORMAT');
    if (code !== 0 || ((products || 'success' in json) && json.success !== true)) return failure('BUSINESS');
    if (retryAt !== null) return failure('RATE', 'LIMIT');
    if (products ? !Array.isArray(json.productList) || !Number.isSafeInteger(json.totalNum) || json.totalNum < 0
      : !Array.isArray(json.skus)) return failure('FORMAT');
    return null;
  }

  function check(condition) {
    if (!condition) throw Error('FORMAT');
  }
  function id(value) {
    check(typeof value === 'string' ? /^\d{1,64}$/.test(value) : Number.isSafeInteger(value) && value > 0);
    return String(value);
  }
  function snapshot(value) {
    check(typeof value === 'string' && value.trim() && value.length <= 200);
    return value;
  }
  function amount(value) {
    check(Number.isSafeInteger(value) && value >= 0);
    return value;
  }
  function product(row) {
    check(typeof row.title === 'string' && row.title.trim() && row.title.length <= 1000 &&
      Number.isInteger(row.status) && Array.isArray(row.skuIdList?.skuIds) && Array.isArray(row.skuList));
    const sku_ids = row.skuIdList.skuIds.map(id);
    const remaining = new Set(sku_ids);
    check(sku_ids.length > 0 && remaining.size === sku_ids.length);
    const quotes = row.skuList.map(sku => {
      const sku_id = id(sku.skuId);
      check(remaining.delete(sku_id));
      return {sku_id, snapshot: snapshot(sku.skuSnapId), list_price: amount(sku.price)};
    });
    check(!remaining.size);
    return {id: id(row.productId), name: row.title, status: row.status, sku_ids, quotes};
  }
  function detail({skuKey, productSkuInfo, status}) {
    check(Number.isInteger(status) && typeof productSkuInfo.skuCode === 'string');
    return {product_id: id(skuKey.productKey.productId), sku_id: id(skuKey.skuId),
      snapshot: snapshot(skuKey.skuSnapId), sku_code: productSkuInfo.skuCode,
      status, detail_price: amount(productSkuInfo.salePrice)};
  }
  function endpoint(stage, args) {
    if (stage === 'products') {
      const {codes, page} = args;
      check(Array.isArray(codes) && codes.length >= 1 && codes.length <= 2 &&
        codes.every(code => typeof code === 'string' && /^\d{6,12}$/.test(code)) &&
        Number.isSafeInteger(page) && page > 0);
      const params = new URLSearchParams({
        token: '', lang: 'zh_CN', pageSize: 20, 'productStatus[]': -1, productSource: '[1,16,32]',
        searchSource: 1, useNew: true, fromProductManager: 1, channelType: 1,
        needRestrictedInfo: true, pageNum: page, 'status[]': -1, spuCode: codes.join(',')
      });
      return ['/shop-faas/mmchannelstradeproductcore/cgi/goods/searchProduct?' + params];
    }
    check(stage === 'details' && Array.isArray(args.quotes) && args.quotes.length);
    const skuSnapKeys = args.quotes.map(q => ({skuId: id(q.sku_id), snapId: snapshot(q.snapshot)}));
    return ['/shop-faas/mmecnodeproductlist/cgi/goods/getProductSkusPreview?token=&lang=zh_CN',
      {productId: id(args.id), skuSnapKeys}];
  }

  function createWechatClient({fetchImpl = globalThis.fetch, cookieReader = () => document.cookie,
    origin, pathname} = {}) {
    const onGoods = () => (origin ?? globalThis.location?.origin) === WECHAT_ORIGIN &&
      (pathname ?? globalThis.location?.pathname) === WECHAT_GOODS_PATH;
    return {async read(stage, args, signal) {
      let retryAt = null;
      const stop = failure => { throw Object.assign(Error(failure.code), failure, {stage}); };
      const format = () => stop({code: 'ACCESS', issue: 'FORMAT', retryAt});
      if (!onGoods()) stop({code: 'LOGIN', issue: 'AUTH', retryAt});
      let path, body;
      try { [path, body] = endpoint(stage, args); }
      catch { format(); }
      const deadline = AbortSignal.timeout(20000);
      const requestSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
      const headers = {};
      let response, json;
      try {
        requestSignal.throwIfAborted();
        const magic = readBizMagicFromCookie(cookieReader());
        if (magic) headers.biz_magic = magic;
        if (body) headers['Content-Type'] = 'application/json';
        response = await fetchImpl(WECHAT_ORIGIN + path, {
          method: body ? 'POST' : 'GET', mode: 'same-origin', credentials: 'include', cache: 'no-store',
          redirect: 'error', headers, signal: requestSignal, body: body ? JSON.stringify(body) : undefined
        });
        retryAt = parseRetryAfter(response.headers?.get('Retry-After'));
        if (response.ok) json = await response.json();
      } catch (error) {
        stop(classifyWechatFailure(stage, response?.status, null, deadline.aborted ? deadline.reason : error, retryAt));
      }
      const failure = classifyWechatFailure(stage, response.status, json, null, retryAt);
      if (failure) stop(failure);
      if (!onGoods()) stop({code: 'LOGIN', issue: 'AUTH', retryAt});
      try {
        const data = stage === 'products' ? {total: json.totalNum, rows: json.productList.map(product)}
          : json.skus.map(detail);
        check(!headers.biz_magic || !JSON.stringify(data).includes(headers.biz_magic));
        return data;
      } catch { format(); }
    }};
  }

  // MV3 uses classic scripts on the merchant pages. Share these pure readers and
  // the injectable client with the worker modules without exposing page resources.
  if (typeof document === 'undefined') {
    globalThis[Symbol.for('rituals.wechat')] = Object.freeze({
      WECHAT_ORIGIN, WECHAT_GOODS_PATH, WECHAT_ACCOUNT_PATH, WECHAT_ACCOUNT_URL, readAccountPage,
      readBizMagicFromCookie, parseRetryAfter, classifyWechatFailure, createWechatClient
    });
    return;
  }
  if (window !== window.top || location.origin !== WECHAT_ORIGIN) return;
  const client = createWechatClient();
  let initialRead = true;
  function accountReply(reply) {
    // A complete tab may still be rendering the account table. Wait only for the
    // first render, never for a refusal, duplicate identity or subsequent change.
    const inspect = () => readAccountPage(document, location, getComputedStyle, initialRead);
    const result = inspect();
    if (result) {
      initialRead = false;
      reply({ok: !!result.data, ...result});
      return false;
    }
    function finish(value) {
      observer.disconnect();
      clearTimeout(timeout);
      initialRead = false;
      reply({ok: !!value.data, ...value});
    }
    const observer = new MutationObserver(() => {
      const current = inspect();
      if (current) finish(current);
    });
    const timeout = setTimeout(() => finish({error: 'SHOP'}), 10000);
    observer.observe(document, {childList: true, subtree: true, characterData: true, attributes: true});
    return true;
  }
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender?.id !== chrome.runtime.id || message?.namespace !== 'rituals-price-audit') return false;
    const {action, args} = message;
    if (action === 'ping') {
      reply({ok: true, ready: location.pathname === WECHAT_GOODS_PATH || location.href === WECHAT_ACCOUNT_URL});
      return false;
    }
    if (action === 'readAccount') return accountReply(reply);
    if (action !== 'products' && action !== 'details') return false;
    void client.read(action, args).then(data => reply({ok: true, data}),
      ({code, issue, retryAt}) => reply({ok: false, error: code, stage: action, issue, retryAt}));
    return true;
  });
})();

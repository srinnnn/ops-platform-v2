(() => {
  'use strict';
  const WEISAS_ORIGIN = 'https://weisas-admin.baozun.com';
  const LOGIN_EXPIRED_CODES = new Set(['110101', '110302', '110303', '110304', '999998']);
  const fail = code => { throw Object.assign(Error(code), {code}); };
  const validId = id => typeof id === 'string' ? /^\d{1,64}$/.test(id) : Number.isSafeInteger(id) && id > 0;
  const name = text => typeof text === 'string' && text.trim() && text.length <= 1000;

  function readWeisasAuthorization(storage) {
    try {
      const raw = (storage ?? globalThis.localStorage).getItem(globalThis.btoa("Authorization"));
      const value = JSON.parse(globalThis.atob(raw));
      return typeof value === 'string' && value.trim() && !/[\x00-\x1f\x7f\u2028\u2029]/.test(value) ? value : '';
    } catch { return ''; }
  }

  function parseWeisasResponse(status, json) {
    if (status === 401 || LOGIN_EXPIRED_CODES.has(String(json?.statusCode))) fail('LOGIN');
    if (status === 429) fail('LIMIT');
    if (status < 200 || status >= 300 || String(json?.statusCode) !== '100010') fail('ACCESS');
    if (!json.data || typeof json.data !== 'object' || Array.isArray(json.data)) fail('FORMAT');
    return json.data;
  }

  function product(row) {
    const {id, code, status, skuIdList} = row ?? {};
    if (!validId(id) || !name(code) || !Number.isInteger(status) || !Array.isArray(skuIdList) ||
        !skuIdList.length || !skuIdList.every(validId) || new Set(skuIdList.map(String)).size !== skuIdList.length)
      fail('FORMAT');
    return {id, code, status, sku_ids: skuIdList};
  }

  function price(row, code) {
    const {itemId, itemCode, skuId, skuCode, skuStatus, itemName, storeSalePrice} = row ?? {};
    if (!validId(itemId) || !validId(skuId) || !name(itemCode) || typeof skuCode !== 'string' ||
        !Number.isInteger(skuStatus)) fail('FORMAT');
    // Substring matches count towards pagination, but only exact matches supply prices.
    const sku_code = String(skuCode);
    const exact = sku_code === code;
    if (exact && (!name(itemName) || !['number', 'string'].includes(typeof storeSalePrice) ||
        !/^\d+(\.\d{1,2})?$/.test(storeSalePrice))) fail('FORMAT');
    return {item_id: itemId, item_code: itemCode, sku_id: skuId, sku_code,
      sku_status: skuStatus, name: exact ? itemName : '', store_sale_price: exact ? String(storeSalePrice) : null};
  }

  function project(action, data, {page, code}) {
    if (action === 'store') {
      if (!validId(data.id) || !name(data.name) || (data.status !== undefined && !Number.isInteger(data.status)))
        fail('SHOP');
      return {id: String(data.id), name: data.name, status: data.status};
    }
    if (action === 'user') {
      if (!validId(data.id) || !/^[1-9]\d*$/.test(String(data.id))) fail('LOGIN');
      return String(data.id);
    }
    const {paginator, list} = data;
    const {totalCount: total, totalPages: pages, hasNextPage} = paginator ?? {};
    if (paginator?.page !== page || !Number.isSafeInteger(total) || total < 0 ||
        !Number.isSafeInteger(pages) || !Array.isArray(list) ||
        (hasNextPage !== undefined && hasNextPage !== (page < pages))) fail('FORMAT');
    return {page, total, pages, rows: list.map(row => action === 'products' ? product(row) : price(row, code))};
  }

  function endpoint(action, {page, code}) {
    if (action === 'store') return ['/api/admin/v1/store/detail'];
    if (action === 'user') return ['/api/admin/v1/user/info?appId=1'];
    if (!Number.isSafeInteger(page) || page < 1) fail('FORMAT');
    if (action === 'products') return ['/api/admin/v1/item/list', {
      page, pageSize: 100, orderList: [{property: 'id', direction: 'DESC'}], listStatus: '2'
    }];
    if (action === 'prices' && typeof code === 'string' && /^\d{6,12}$/.test(code))
      return ['/api/storeprice/list.json', {page, pageSize: 100, skuCode: code}];
    fail('FORMAT');
  }

  function createMiniWeisasClient({fetchImpl = globalThis.fetch, storage, origin} = {}) {
    return {async read(action, args = {}, signal) {
      if ((origin ?? globalThis.location?.origin) !== WEISAS_ORIGIN) fail('ACCESS');
      const [path, body] = endpoint(action, args);
      const headers = {};
      const deadline = AbortSignal.timeout(20000);
      const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      let response, json;
      try {
        requestSignal.throwIfAborted();
        const auth = readWeisasAuthorization(storage);
        if (auth) headers.Authorization = auth;
        if (body) headers['Content-Type'] = 'application/json';
        response = await fetchImpl(WEISAS_ORIGIN + path, {
          method: body ? 'POST' : 'GET', mode: 'same-origin', credentials: 'include',
          redirect: 'error', cache: 'no-store', signal: requestSignal, headers,
          body: body ? JSON.stringify(body) : undefined
        });
        if (response.ok) json = await response.json();
      } catch (error) {
        fail(deadline.aborted || error?.name === 'TimeoutError' ? 'TIMEOUT' :
          error?.name === 'SyntaxError' ? 'FORMAT' : 'NETWORK');
      }
      const result = project(action, parseWeisasResponse(response.status, json), args);
      if (headers.Authorization && JSON.stringify(result).includes(headers.Authorization)) fail('FORMAT');
      return result;
    }};
  }

  // A static worker import shares the same client with the module tests. The isolated
  // page keeps it entirely inside this closure and only answers fixed read actions.
  if (typeof document === 'undefined') {
    globalThis[Symbol.for('rituals.weisas')] = Object.freeze({
      WEISAS_ORIGIN, LOGIN_EXPIRED_CODES, readWeisasAuthorization, parseWeisasResponse, createMiniWeisasClient
    });
    return;
  }
  if (window !== window.top || location.origin !== WEISAS_ORIGIN) return;
  const client = createMiniWeisasClient();
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender?.id !== chrome.runtime.id || message?.namespace !== 'rituals-price-audit') return false;
    const {action, args} = message;
    if (action === 'ping') {
      reply({ok: true, ready: true});
      return false;
    }
    if (!['store', 'user', 'products', 'prices'].includes(action)) return false;
    void client.read(action, args).then(data => reply({ok: true, data}),
      error => reply({ok: false, error: error.code ?? 'FORMAT'}));
    return true;
  });
})();

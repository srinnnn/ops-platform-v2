// MAIN world, limited to the plugin's temporary catalogue page. The storefront supplies
// its own authenticated requests. This observer never initiates requests or reads their headers.
(() => {
  'use strict';
  const origin = 'https://weisas-admin.baozun.com';
  const marker = new URLSearchParams(location.search).get('opsBapeReader');
  if (window !== window.top || location.origin !== origin || location.pathname !== '/newframe/' ||
      !/^[a-f0-9]{32}$/.test(marker || '') || location.hash.split('?')[0] !== '#/commodity/commoditylibrary') return;

  let store, firstId, changed = false;
  let waiting;
  let expected;
  const send = (id, fields) =>
    window.postMessage({type:'BAPE_OBSERVATION', marker, id, ...fields}, origin);

  window.addEventListener('message', event => {
    const message = event.data;
    if (event.origin !== origin || event.source !== window || message?.marker !== marker) return;
    const {type, id, code, status, request} = message;
    if (typeof id !== 'string' || id.length !== 36) return;
    if (type === 'BAPE_STORE') {
      if (store) send(id, store);
      else waiting = id;
    }
    if (type === 'BAPE_EXPECT' && store?.store_id && typeof code === 'string' &&
        code.length <= 64 && ['1','2'].includes(status)) {
      expected = {code, status, id, store};
      send(id, {ready:true});
    }
    if (type === 'BAPE_COUNT' && expected && request === expected.id) {
      if (expected.result) send(id, expected.result);
      else expected.waiting = id;
    }
  });

  function identify(body) {
    const shop = body?.data;
    store = body?.statusCode === '100010' && shop?.name === 'Bape商城' &&
      Number.isSafeInteger(shop.id) && shop.id > 0 ? {store_id:String(shop.id)} :
      {state:body?.statusCode === '110101' ? 'login' : 'mismatch'};
    if (firstId && firstId !== store.store_id) changed = true;
    if (changed) store = {state:store.state === 'login' ? 'login' : 'mismatch'};
    else firstId = store.store_id;
    if (waiting) send(waiting, store);
    waiting = undefined;
  }

  function count(request, body) {
    const {list, paginator:p} = body?.data || {};
    const complete = request.store === store && body?.statusCode === '100010' &&
      Array.isArray(list) && list.length <= 10 && p?.page === 1 && p.limit === 10 &&
      p.totalCount === list.length && p.totalPages === (list.length ? 1 : 0) && p.hasNextPage === false &&
      list.every(item => item?.code === request.code);
    request.result = complete ?
      {code:request.code, status:request.status, store_id:store.store_id, count:list.length} :
      {state:body?.statusCode === '110101' ? 'login' : 'failed'};
    if (request.waiting) send(request.waiting, request.result);
  }

  function reader(method, address, raw) {
    let url;
    try { url = new URL(address, origin); } catch { return; }
    if (url.origin !== origin || url.search || url.hash) return;
    if (method === 'GET' && url.pathname === '/api/admin/v1/store/detail') return identify;
    if (method !== 'POST' || url.pathname !== '/api/admin/v1/item/list' ||
        !expected || expected.used || typeof raw !== 'string') return;
    let q;
    try { q = JSON.parse(raw); } catch { return; }
    const current = expected;
    if (q?.page !== 1 || q.pageSize !== 10 || q.code !== current.code || q.listStatus !== current.status ||
        Object.keys(q).some(key => !['code','page','pageSize','orderList','listStatus'].includes(key))) return;
    current.used = true;
    return body => count(current, body);
  }

  function sameAddress(start, end) {
    try { return new URL(start, origin).href === end; } catch { return false; }
  }

  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, address, ...args) {
    const result = open.call(this, method, address, ...args);
    if (!((method === 'GET' && sameAddress(address, origin + '/api/admin/v1/store/detail')) ||
          (method === 'POST' && sameAddress(address, origin + '/api/admin/v1/item/list')))) return result;
    const sendRequest = XMLHttpRequest.prototype.send;
    this.send = function(...body) {
      delete this.send;
      const read = reader(method, address, body[0]);
      if (read) this.addEventListener('load', () => {
        if (this.status !== 200 || !sameAddress(address, this.responseURL)) { read(null); return; }
        try { read(this.responseType === 'json' ? this.response : JSON.parse(this.responseText)); }
        catch { read(null); }
      }, {once:true});
      return sendRequest.apply(this, body);
    };
    return result;
  };

  const fetchPage = window.fetch;
  window.fetch = function(input, init) {
    const result = fetchPage.apply(this, arguments);
    const address = input?.url || input;
    const read = reader(init?.method || input?.method || 'GET', address, init?.body);
    if (read) result.then(response => {
      if (response.status !== 200 || response.redirected || !sameAddress(address,response.url)) return null;
      return response.clone().json();
    }).then(read).catch(() => read(null));
    return result;
  };
})();

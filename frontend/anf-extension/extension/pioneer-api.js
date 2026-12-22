'use strict';

// Only the already signed-in Pioneer top frame issues these read-only requests.
globalThis.pioneerAPI = function pioneerAPI(shop) {
  if (location.origin !== 'https://pioneer.baozun.com' || window !== window.top ||
      !['ANF0S01', 'HCO0S01'].includes(shop)) throw Error('需要已登录的 Pioneer 工作台。');
  const root = 'https://unexapi.baozun.com/';
  const promotions = root + 'promotion-engine-operation/promotion/';
  let tail = Promise.resolve();
  function request(url, body, signal) {
    const send = async () => {
      signal?.throwIfAborted();
      if (url !== root + 'pd-searcher/products/search-list' && url !== promotions + 'list' &&
          !(url.startsWith(promotions) && /^P[0-9]{1,79}$/.test(url.slice(promotions.length)))) {
        throw Error('该查询不在复查范围内。');
      }
      const headers = {timezone:'UTC+08:00', lang:'zh_CN', storecode:shop,
        'unex-store-code':shop, saastenantcode:'ANF', accept:'application/json, text/plain, */*'};
      if (body) headers['Content-Type'] = 'application/json';
      const response = await fetch(url, {method:'POST', credentials:'include', redirect:'error',
        cache:'no-store', headers, signal, body:body ? JSON.stringify(body) : undefined});
      if (response.status === 401) throw Object.assign(Error('Pioneer 登录已失效。'), {code:'LOGIN_REQUIRED'});
      if (response.status === 403) throw Error('当前 Pioneer 账号无权查询此店铺，请核实品牌权限。');
      if (!response.ok) throw Error('Pioneer 查询未完成，已暂停本次核对。');
      const envelope = await response.json();
      if (envelope?.success !== true || !envelope.data) throw Error('Pioneer 没有返回有效的复查数据。');
      return envelope;
    };
    const pending = tail.then(send);
    tail = pending.catch(() => {});
    return pending;
  }
  async function readDetail(id, signal) {
    if (!/^P[0-9]{1,79}$/.test(id)) throw Error('请核实活动编号。');
    const {data} = await request(promotions + id, null, signal);
    return data;
  }
  async function detail(id, signal) {
    const data = await readDetail(id, signal);
    if (data.tenantCode !== 'ANF' || data.baseInfo?.bizId !== id || data.baseInfo.storeCode !== shop ||
        data.baseLimit?.stores?.length !== 1 || data.baseLimit.stores[0]?.storeCode !== shop) {
      throw Error('Pioneer 返回的活动或店铺与任务不符。');
    }
    return data;
  }
  async function preflight(id, signal) {
    const {tenantCode, baseInfo:info, baseLimit:limit} = await readDetail(id, signal);
    const store = info?.storeCode;
    if (tenantCode !== 'ANF' || info?.bizId !== id || !['ANF0S01','HCO0S01'].includes(store) ||
        limit?.limitStoreCode !== true || limit.storeCode !== store || !Array.isArray(limit.stores) ||
        limit.stores.length !== 1 || limit.stores[0]?.storeCode !== store) return 'UNVERIFIED';
    if (store !== shop) return 'BRAND_MISMATCH';
    if (info.status === 4) return 'TERMINATED';
    return [1, 2, 20].includes(info.status) ? 'MATCH' : 'UNVERIFIED';
  }
  return {request,detail,preflight};
};

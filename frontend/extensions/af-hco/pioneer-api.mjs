export const pioneer = 'https://pioneer.baozun.com';
const root = 'https://unexapi.baozun.com';
const promotion = root + '/promotion-engine-operation/promotion/';
export const listUrl = promotion + 'list';
export const productUrl = root + '/pd-searcher/products/search-list';
export const origins = [pioneer + '/*', root + '/*'];

export const validId = id => typeof id === 'string' && /^P[0-9]{1,79}$/.test(id);

export function shopFor(brand) {
  if (brand !== 'ANF' && brand !== 'HCO') throw Error('请核对 AF/HCO 品牌。');
  return brand + '0S01';
}

function checkShop(shop) {
  if (!['ANF0S01', 'HCO0S01'].includes(shop)) throw Error('请核对 Pioneer 店铺。');
}

export function checkStore(detail, shop) {
  checkShop(shop);
  const limit = detail?.baseLimit;
  if (detail?.tenantCode !== 'ANF' || detail.baseInfo?.storeCode !== shop ||
      limit?.limitStoreCode !== true || limit.storeCode !== shop || !Array.isArray(limit.stores) ||
      limit.stores.length !== 1 || limit.stores[0]?.storeCode !== shop) {
    throw Error('活动不属于当前店铺，请核对品牌和店铺范围。');
  }
}

async function bindPioneerTab(signal) {
  const tabs = await chrome.tabs.query({url: origins[0]});
  signal?.throwIfAborted();
  const candidates = tabs.filter(item => !item.pendingUrl && !item.discarded &&
    item.url?.startsWith(pioneer + '/') && Number.isInteger(item.id));
  if (!candidates.length) throw Error('请打开 Pioneer 并登录后再核对。');
  candidates.sort((a, b) => Number(b.active === true) - Number(a.active === true));
  for (const {id: tabId} of candidates) {
    const send = message => chrome.tabs.sendMessage(tabId, {kind: 'af-hco-pioneer', ...message}, {frameId: 0});
    const id = crypto.randomUUID();
    let reply;
    try {
      reply = await send({id, ping: true});
    } catch {
      // Tabs opened before the extension loaded may have no content script.
    }
    signal?.throwIfAborted();
    if (reply?.ok === true) return send;
  }
  throw Error('请刷新已打开的 Pioneer 页面后再核对。');
}

// Bind a review to one Pioneer tab. Only its top-frame content script can issue HTTP requests.
export async function connectPioneer(shop, signal) {
  checkShop(shop);
  signal?.throwIfAborted();
  if (!await chrome.permissions.contains({origins})) throw Error('请先在插件设置中授权 Pioneer 站点。');
  signal?.throwIfAborted();
  const send = await bindPioneerTab(signal);

  async function request(url, body, stop = signal) {
    stop?.throwIfAborted();
    if (url !== productUrl && url !== listUrl &&
        !(typeof url === 'string' && url.startsWith(promotion) && validId(url.slice(promotion.length)))) {
      throw Error('仅允许查询 Pioneer 活动及商品。');
    }
    const id = crypto.randomUUID();
    const cancel = () => { void send({id, cancel: true}).catch(() => {}); };
    stop?.addEventListener('abort', cancel, {once: true});
    try {
      const reply = await send({id, shop, url, body});
      stop?.throwIfAborted();
      if (reply?.status === 401) throw Object.assign(Error('请重新登录 Pioneer。'), {code: 'LOGIN_REQUIRED'});
      if (reply?.status === 403) throw Object.assign(Error('当前账号无权查询此店铺，请核对权限。'),
        {code: 'SHOP_FORBIDDEN'});
      if (!reply?.ok || reply.envelope?.success !== true || !reply.envelope.data) {
        throw Error('Pioneer 查询失败，请检查登录状态和活动信息。');
      }
      return reply.envelope;
    } finally {
      stop?.removeEventListener('abort', cancel);
    }
  }

  async function detail(id, stop = signal) {
    if (!validId(id)) throw Error('请核对活动编号。');
    const {data} = await request(promotion + id, null, stop);
    checkStore(data, shop);
    return data;
  }
  return {request, detail};
}

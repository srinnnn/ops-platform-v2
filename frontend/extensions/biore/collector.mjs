import {QN_ORIGIN, verifyQnShop, qnQuery} from './qn-api.mjs';
import {OMS_ORIGIN, OMS_ALLOWED_PATHS, verifyOmsShop, omsQuery} from './oms-api.mjs';

const namespace = 'biore-review';
const qn = {id: 'biore-qn', label: '碧柔千牛', origins: [QN_ORIGIN + '/*']};
const oms = {id: 'biore-oms', label: '碧柔 OMS', origins: [OMS_ORIGIN + '/*']};
const messages = {
  LOGIN_REQUIRED: '请登录对应后台后重试。',
  WRONG_SHOP: '请切换到碧柔指定店铺后重试。',
  INVALID_QUERY: '请核对查询类型、商品、活动编号和页码。',
  INVALID_RESPONSE: '查询结果与店铺、商品或分页信息不一致，请核对后台数据。',
  ACCESS_REQUIRED: '请在插件设置中授权访问对应后台。',
  TAB_REQUIRED: '请打开对应后台，已打开的页面请刷新后再试。',
  READ_FAILED: '未能读取数据，请检查后台登录状态和网络后重试。'
};

function failure(code) {
  if (!Object.hasOwn(messages, code)) code = 'READ_FAILED';
  return {ok: false, code, message: messages[code]};
}

function checkIdentity(site, reply) {
  if (site === qn) verifyQnShop(reply.shop, reply.origin ?? null);
  else verifyOmsShop(reply.shop, reply.shopCode ?? null, reply.origin ?? null);
}

// An older document may have no receiver, or a receiver from a previous install.
async function probe(tabs, id, version) {
  let timer;
  try {
    const reply = await Promise.race([
      tabs.sendMessage(id, {namespace, action: 'ping'}, {frameId: 0}),
      new Promise(resolve => { timer = setTimeout(resolve, 1000); })
    ]);
    if (reply?.version === version && reply.namespace === namespace) return reply;
  } catch {
    // Keep looking for a live document.
  } finally {
    clearTimeout(timer);
  }
}

async function read(site, query) {
  const {tabs, runtime, permissions} = globalThis.chrome;
  if (!await permissions.contains({origins: site.origins})) return failure('ACCESS_REQUIRED');
  const version = runtime.getManifest().version;
  const candidates = await tabs.query({url: site.origins});
  let reason = 'TAB_REQUIRED';
  for (const tab of candidates) {
    if (tab.discarded || tab.pendingUrl || !Number.isInteger(tab.id) ||
        !tab.url?.startsWith(site.origins[0].slice(0, -1))) continue;
    const ping = await probe(tabs, tab.id, version);
    if (!ping) continue;
    if (ping.ok !== true) {
      reason = ping.code;
      continue;
    }
    try {
      checkIdentity(site, ping);
    } catch {
      reason = 'WRONG_SHOP';
      continue;
    }
    const result = await tabs.sendMessage(tab.id, {namespace, ...query}, {frameId: 0});
    if (result?.namespace !== namespace || result.version !== version) return failure('TAB_REQUIRED');
    if (result.ok !== true) return failure(result.code);
    checkIdentity(site, result);
    return {ok: true, data: result.data};
  }
  return failure(reason);
}

export default {
  namespace,
  requiresDeviceBinding: false,
  siteOrigins: [...qn.origins, ...oms.origins],
  sites: [qn, oms],
  async handleMessage({action, payload = {}}) {
    // SDK masks thrown exceptions. Send only local, actionable errors through the bridge.
    try {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return failure('INVALID_QUERY');
      if (OMS_ALLOWED_PATHS.some(path => action === 'oms.' + path))
        return await read(oms, omsQuery(action, payload));
      return await read(qn, qnQuery(action, payload));
    } catch (error) {
      return failure(error?.code);
    }
  }
};

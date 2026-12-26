import {WEISAS_ORIGIN, collectMiniChannel, verifyMiniIdentity} from './weisas-api.mjs';
import {WECHAT_ORIGIN, WECHAT_GOODS_PATH, collectWechatChannel} from './wechat-api.mjs';
import {WECHAT_ACCOUNT_URL} from './account-dom.mjs';

const namespace = 'rituals-price-audit';
const mini = 'mini_program', wechat = 'wechat_shop';
const sites = [
  {id: 'rituals-weisas', label: '智慧商城', origins: [WEISAS_ORIGIN + '/*']},
  {id: 'rituals-wechat', label: '微信小店', origins: [WECHAT_ORIGIN + '/*']}
];

export async function pickReadyTab(chromeApi, queryUrl, pathRegex, namespace) {
  const {tabs} = chromeApi;
  const origin = new URL(queryUrl).origin;
  for (const tab of await tabs.query({url: queryUrl})) {
    if (!Number.isInteger(tab.id) || tab.discarded || tab.pendingUrl || tab.status !== 'complete' ||
        !tab.url?.startsWith(origin + '/') || !pathRegex.test(tab.url.slice(origin.length))) continue;
    try {
      const result = await tabs.sendMessage(tab.id, {namespace, action: 'ping'}, {frameId: 0});
      if (result?.ok === true && result.ready === true) return {ok: true, tab};
    } catch { /* Tabs opened before installation may have no listener. */ }
  }
  const site = origin === WECHAT_ORIGIN ? '微信小店商品列表' : '智慧商城后台';
  return {ok: false, error: 'TAB_NOT_READY', message: '请打开并刷新' + site + '页面，确认已登录后再继续。'};
}

function failure(code, stage, issue, retryAt = null) {
  return Object.assign(Error(code), {code, stage, issue, retryAt});
}

export function createWechatAccountReader(chromeApi, productTab, namespace) {
  const {tabs} = chromeApi;
  const controller = new AbortController();
  const url = WECHAT_ACCOUNT_URL;
  const activatedDuringOpen = new Set();
  let ownedId, loaded = false, taken = false;
  function stop() {
    controller.abort(failure('SHOP', 'account', 'SHOP'));
  }
  function takeover() {
    taken = true;
    stop();
  }
  function activated({tabId}) {
    if (ownedId === undefined) activatedDuringOpen.add(tabId);
    else if (tabId === ownedId) takeover();
  }
  function updated(id, change) {
    if (id === productTab.id && (change.url || change.status === 'loading' || change.discarded)) stop();
    if (id !== ownedId) return;
    if (change.pinned || (change.url && (loaded || change.url !== url)) ||
        (change.pendingUrl && (loaded || change.pendingUrl !== url)) ||
        (loaded && change.status === 'loading')) takeover();
  }
  function sameWindow(tab) {
    return tab.windowId === productTab.windowId && tab.incognito === productTab.incognito;
  }
  async function productReady() {
    const tab = await tabs.get(productTab.id);
    return sameWindow(tab) && !tab.discarded && !tab.pendingUrl && tab.status === 'complete' &&
      tab.url?.startsWith(WECHAT_ORIGIN + '/') && new URL(tab.url).pathname === WECHAT_GOODS_PATH;
  }
  function untouched(tab) {
    if (tab.id !== ownedId || !sameWindow(tab) || tab.active || tab.pinned || tab.discarded ||
        (loaded && (tab.pendingUrl || tab.url !== url || tab.status !== 'complete'))) takeover();
    return !taken && !tab.pendingUrl && tab.url === url && tab.status === 'complete';
  }
  async function open() {
    tabs.onActivated.addListener(activated);
    tabs.onUpdated.addListener(updated);
    const tab = await tabs.create({windowId: productTab.windowId, url, active: false});
    if (!Number.isInteger(tab?.id) || tab.id === productTab.id) return false;
    ownedId = tab.id;
    if (activatedDuringOpen.has(ownedId) || tab.active || tab.pinned || !sameWindow(tab)) takeover();
    const until = Date.now() + 15000;
    while (!controller.signal.aborted && Date.now() < until) {
      const current = await tabs.get(ownedId);
      if (untouched(current)) {
        loaded = true;
        return true;
      }
      if (taken || (current.pendingUrl && current.pendingUrl !== url) ||
          (current.url && current.url !== 'about:blank' && current.url !== url)) {
        takeover();
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  }
  async function read() {
    const paused = {ok: false, error: 'SHOP'};
    try {
      if (controller.signal.aborted || !await productReady()) return paused;
      if (ownedId === undefined && !await open()) return paused;
      if (!untouched(await tabs.get(ownedId)) || controller.signal.aborted) return paused;
      const result = await tabs.sendMessage(ownedId, {namespace, action: 'readAccount'}, {frameId: 0});
      if (!await productReady() || !untouched(await tabs.get(ownedId)) || controller.signal.aborted) return paused;
      if (result?.error) return {ok: false, error: result.error};
      if (!result?.ok || result.data?.shop?.length !== 1) return paused;
      const {id, name} = result.data.shop[0];
      if (!/^wx[a-f0-9]{16}$/.test(id) || typeof name !== 'string' || !name.trim() || name.length > 1000)
        return paused;
      return {ok: true, data: {shop: [{id, name}]}};
    } catch { return paused; }
  }
  async function close() {
    try {
      if (ownedId !== undefined && !taken && untouched(await tabs.get(ownedId))) await tabs.remove(ownedId);
    } catch { /* Never guess ownership if the tab disappeared or became inaccessible. */ }
    finally {
      tabs.onActivated.removeListener(activated);
      tabs.onUpdated.removeListener(updated);
      ownedId = undefined;
    }
  }
  return {read, close, signal: controller.signal};
}

const messages = {
  LOGIN: '登录已失效，请登录对应商家后台后继续原任务。',
  SHOP: '无法确认店铺，请核对当前店铺和账号页，保持页面不动后继续原任务。',
  OPERATOR_CHANGED: '操作员已变化，请重新登录原账号后继续原任务。',
  LIMIT: '操作频繁，已暂停采集，请稍后继续原任务。',
  ACCESS: '商家后台未允许本次读取，请检查访问权限和安全验证。',
  NETWORK: '读取中断，请检查网络后继续原任务。',
  TIMEOUT: '商家后台响应超时，请稍后继续原任务。',
  FORMAT: '商品或价格信息不完整，请核对商家后台数据。',
  DRIFT: '采集期间商品或价格有变化，请确认数据稳定后继续原任务。',
  SITE_PERMISSION_REQUIRED: '请打开插件选项页，点击授权对应的商家站点，再刷新商家页面。',
  TAB_NOT_READY: '商家页面已变更，请刷新页面并确认已登录。',
  BUSY: '采集正在进行，请等待本次采集结束。'
};

function pause(channel, error) {
  const reason = Object.hasOwn(messages, error?.code) ? error.code : 'FORMAT';
  const issue = ['AUTH', 'FORBIDDEN', 'RATE', 'SERVICE', 'HTTP', 'TIMEOUT', 'NETWORK',
    'FORMAT', 'BUSINESS', 'SHOP', 'DRIFT'].includes(error?.issue) ? error.issue : undefined;
  const stage = ['account', 'store', 'user', 'products', 'prices', 'details'].includes(error?.stage)
    ? error.stage : undefined;
  const retryAt = Number.isSafeInteger(error?.retryAt) ? error.retryAt : null;
  return {ok: false, error: reason, channel, reason, stage, issue, retryAt,
    message: messages[issue] ?? messages[reason]};
}

async function permit(chromeApi, site) {
  if (!await chromeApi.permissions.contains({origins: site.origins})) throw failure('SITE_PERMISSION_REQUIRED');
}

function tabClient(chromeApi, site, tab) {
  return {async read(action, args, signal) {
    await permit(chromeApi, site);
    signal?.throwIfAborted();
    let reply;
    try {
      reply = await chromeApi.tabs.sendMessage(tab.id, {namespace, action, args}, {frameId: 0});
    } catch { throw failure('TAB_NOT_READY', action); }
    if (!reply?.ok) throw failure(reply?.error, action, reply?.issue, reply?.retryAt);
    signal?.throwIfAborted();
    return reply.data;
  }};
}

async function runChannel(chromeApi, channel, expectedShopId, codes) {
  const isMini = channel === mini;
  const site = isMini ? sites[0] : sites[1];
  const path = isMini ? /^\// : /^\/shop\/goods\/list(?:[?#]|$)/;
  await permit(chromeApi, site);
  const ready = await pickReadyTab(chromeApi, site.origins[0], path, namespace);
  if (!ready.ok) throw failure(ready.error);
  const client = tabClient(chromeApi, site, ready.tab);
  if (isMini) {
    if (!codes) {
      await verifyMiniIdentity(client, expectedShopId);
      return;
    }
    return collectMiniChannel({client, expectedShopId, codes});
  }
  const account = createWechatAccountReader(chromeApi, ready.tab, namespace);
  async function verifyAccount() {
    await permit(chromeApi, site);
    const result = await account.read();
    if (!result.ok) {
      const issue = {LOGIN: 'AUTH', ACCESS: 'FORBIDDEN', LIMIT: 'RATE', SHOP: 'SHOP'}[result.error];
      throw failure(result.error, 'account', issue);
    }
    const shop = result.data.shop[0];
    if (shop.id !== expectedShopId) throw failure('SHOP', 'account', 'SHOP');
    return shop;
  }
  let capture;
  try {
    if (!codes) {
      await verifyAccount();
    } else {
      capture = await collectWechatChannel({client, verifyAccount, expectedShopId, codes, signal: account.signal});
    }
  } finally {
    await account.close();
  }
  account.signal.throwIfAborted();
  return capture;
}

// One active collection across Portal tabs. A second request must never queue a replay.
let busy = false;
async function handleMessage({action, payload}) {
  if (busy) return pause(undefined, failure('BUSY'));
  busy = true;
  let channel;
  try {
    const shops = payload?.channel_shops;
    if (!['preflight', 'collect'].includes(action) ||
        typeof shops?.[mini] !== 'string' || !/^\d{1,64}$/.test(shops[mini]) ||
        typeof shops[wechat] !== 'string' || !/^wx[a-f0-9]{16}$/.test(shops[wechat])) throw failure('FORMAT');
    const collecting = action === 'collect';
    // Run the paced search first so the other completed snapshot does not age during its waits.
    const channels = collecting ? [wechat, mini] : [mini, wechat];
    if (collecting) {
      const codes = payload.codes;
      if (!codes || !channels.some(key => codes[key]?.length) || Object.keys(codes).some(key =>
        !channels.includes(key) || !Array.isArray(codes[key]) || new Set(codes[key]).size !== codes[key].length ||
        !codes[key].every(code => typeof code === 'string' && /^\d{6,12}$/.test(code)))) throw failure('FORMAT');
    }
    const captures = [];
    for (channel of channels) {
      const codes = collecting ? payload.codes[channel] : undefined;
      if (collecting && !codes?.length) continue;
      const capture = await runChannel(globalThis.chrome, channel, shops[channel], codes);
      if (collecting) captures.push(capture);
    }
    return collecting ? {ok: true, captures} : {ok: true};
  } catch (error) {
    return pause(channel, error);
  } finally {
    busy = false;
  }
}

export default {namespace, requiresDeviceBinding: false, sites, handleMessage};

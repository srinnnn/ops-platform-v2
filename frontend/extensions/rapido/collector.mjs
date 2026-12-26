import {INNO_ORIGIN} from './inno-api.mjs';

const namespace = 'rapido-review';
const origins = [INNO_ORIGIN + '/*'];
const actions = new Set(['ping', 'preflight', 'collectCoupons', 'listPromotions', 'collectPromotion']);

async function isReady(tabId) {
  let timer;
  try {
    const pong = await Promise.race([
      chrome.tabs.sendMessage(tabId, {namespace, action: 'ping'}, {frameId: 0}),
      new Promise(resolve => { timer = setTimeout(resolve, 1500); }),
    ]);
    return pong?.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function handleMessage(request) {
  if (request?.namespace !== namespace || !actions.has(request.action))
    return {ok: false, code: 'INVALID_ACTION', message: '请核对工作站和插件版本。'};
  try {
    if (!await chrome.permissions.contains({origins}))
      return {ok: false, code: 'SITE_PERMISSION_REQUIRED', message: '请打开插件选项页，点击授权 RAPIDO 商家后台（三星法绅）。'};

    const tabs = await chrome.tabs.query({url: origins[0]});
    if (!tabs.length)
      return {ok: false, code: 'MERCHANT_TAB_REQUIRED', message: '请打开 RAPIDO 商家后台并登录三星法绅。'};
    for (const tab of tabs) {
      if (!Number.isInteger(tab.id) || tab.id < 0 || tab.discarded === true || tab.pendingUrl != null) continue;
      if (!await isReady(tab.id)) continue;
      if (request.action === 'ping') return {ok: true};
      // 只在探活阶段轮询。开始读取后不向另一页重发任务。
      const reply = await chrome.tabs.sendMessage(tab.id,
        {namespace, action: request.action, payload: request.payload}, {frameId: 0});
      if (typeof reply?.ok === 'boolean') return reply;
      break;
    }
    return {ok: false, code: 'MERCHANT_TAB_REFRESH_REQUIRED', message: '请切到已登录的 RAPIDO 商家后台，刷新该页后继续原任务。'};
  } catch {
    return {ok: false, code: 'MERCHANT_UNAVAILABLE', message: '商家后台连接中断，请检查登录状态后继续原任务。'};
  }
}

export default {
  namespace,
  requiresDeviceBinding: false,
  sites: [{id: 'rapido-innoadmin', label: 'RAPIDO 商家后台（三星法绅）', origins}],
  handleMessage,
};

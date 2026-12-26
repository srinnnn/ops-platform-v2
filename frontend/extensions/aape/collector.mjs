import {WEISAS_ORIGIN} from './weisas-api.mjs';
import {base64ToBytes, sha256} from './export-flow.mjs';

const namespace = 'aape-price-review';
const origins = [WEISAS_ORIGIN + '/*'];
const actions = new Map([
  ['preflight', 'preflight'], ['status', 'preflight'], ['startInventory', 'collectInventory'],
  ['submitExport', 'submitExport'], ['pollExport', 'pollExport'], ['downloadExport', 'downloadExport'],
  ['readChunk', 'readChunk'], ['releaseTransfer', 'releaseTransfer'],
]);

async function readyTab() {
  const tabs = await chrome.tabs.query({url: WEISAS_ORIGIN + '/newframe/*'});
  // 固定探测顺序，切换活动页签不应把后续分片请求转到另一个页面。
  for (const tab of tabs.sort((a, b) => a.id - b.id)) {
    if (!Number.isInteger(tab.id) || tab.discarded || tab.pendingUrl) continue;
    let timer;
    try {
      const reply = await Promise.race([
        chrome.tabs.sendMessage(tab.id, {namespace, action: 'ping'}, {frameId: 0}),
        new Promise(resolve => { timer = setTimeout(resolve, 1000); }),
      ]);
      if (reply?.ok === true && reply.ready === true) return tab.id;
    } catch {
      // 安装或更新前打开的页面可能没有监听器。
    } finally {
      clearTimeout(timer);
    }
  }
}

async function handleMessage(request) {
  const action = actions.get(request.action);
  if (!action) return {ok: false, code: 'INVALID_ACTION', message: '请核对插件版本。'};
  try {
    if (!await chrome.permissions.contains({origins}))
      return {ok: false, code: 'SITE_PERMISSION_REQUIRED', message: '请在插件选项页点击授权 AAPE 智慧商城后台。'};
    const tabId = await readyTab();
    if (tabId === undefined)
      return {ok: false, code: 'MERCHANT_TAB_REQUIRED', message: '请打开智慧商城后台，登录指定店铺并刷新后台页面后继续。'};
    const reply = await chrome.tabs.sendMessage(tabId, {namespace, action, payload: request.payload}, {frameId: 0});
    if (action === 'readChunk' && reply?.ok) {
      if (reply.index !== request.payload.index || await sha256(base64ToBytes(reply.dataBase64)) !== reply.sha256)
        return {ok: false, code: 'INVALID_CHUNK', message: '文件分片校验失败，请从原导出记录重新下载。'};
    }
    if (reply) return reply;
  } catch {
    // 只有探测可以换页重试。业务请求一旦发出，断线时无法判断是否已受理。
  }
  return {ok: false, code: 'MERCHANT_UNAVAILABLE', message: '未收到智慧商城回复，请保留原任务并核对导出记录，切勿重复提交。'};
}

export default {
  namespace,
  siteOrigins: origins,
  requiresDeviceBinding: false,
  sites: [{id: 'aape-weisas', label: 'AAPE 智慧商城后台', origins}],
  handleMessage,
};

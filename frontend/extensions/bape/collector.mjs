import {WEISAS_ORIGIN} from './weisas-api.mjs';

const namespace = 'bape-price-review';
const origins = [WEISAS_ORIGIN + '/*'];
const actions = new Map([
  ['preflight', 'preflight'], ['status', 'preflight'], ['startInventory', 'collectInventory'],
  ['submitExport', 'submitExport'], ['pollExport', 'pollExport'], ['downloadExport', 'downloadExport'],
  ['readChunk', 'readChunk'], ['releaseTransfer', 'releaseTransfer'],
]);

async function handleMessage(request, context) {
  try {
    if (!await chrome.permissions.contains({origins}))
      return {ok: false, code: 'SITE_PERMISSION_REQUIRED', message: '请在插件选项页点击授权 BAPE 智慧商城后台。'};
    const action = actions.get(request.action);
    if (!action) return {ok: false, code: 'INVALID_ACTION', message: '请核对插件版本。'};
    const tabs = await chrome.tabs.query({url: WEISAS_ORIGIN + '/newframe/*'});
    if (tabs.length > 1)
      return {ok: false, code: 'IDENTITY_AMBIGUOUS', message: '请只保留一个登录原账号的智慧商城后台标签页。'};
    if (!Number.isInteger(tabs[0]?.id) || tabs[0].pendingUrl)
      return {ok: false, code: 'MERCHANT_TAB_REQUIRED', message: '请打开智慧商城后台并登录店铺 22。'};
    const reply = await chrome.tabs.sendMessage(tabs[0].id,
      {namespace, action, payload: request.payload}, {frameId: 0});
    if (reply) return reply;
  } catch {
    // 消息中断时无法判定后台是否已受理，绝不重放。
  }
  return {ok: false, code: 'MERCHANT_UNAVAILABLE', message: '未收到智慧商城回复，请保留原任务并核对导出记录，切勿重复提交。'};
}

export default {
  namespace,
  requiresDeviceBinding: false,
  sites: [{id: 'bape-weisas', label: 'BAPE 智慧商城后台', origins}],
  handleMessage,
};

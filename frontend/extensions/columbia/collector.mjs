import {WEIMOB_ORIGIN, isWeimobPage, readWeimobPage} from './weimob-reader.mjs';

const namespace = 'columbia-review';
const siteOrigins = [WEIMOB_ORIGIN + '/*'];

async function send(id, action) {
  try {
    return await chrome.tabs.sendMessage(id, {namespace, action}, {frameId: 0});
  } catch {
    // Pre-install tabs have no listener. A tab can also close during a read.
    return null;
  }
}

async function handleMessage({action}) {
  if (action !== 'read') throw Error('UNSUPPORTED_ACTION');
  if (!await chrome.permissions.contains({origins: siteOrigins})) {
    return {status: 'WRONG_PAGE', message: '请先在插件设置中允许访问微盟后台。'};
  }

  const tabs = await chrome.tabs.query({url: siteOrigins});
  const candidates = tabs.filter(tab => Number.isInteger(tab.id) && !tab.discarded &&
    !tab.pendingUrl && isWeimobPage(tab.url));
  const ready = [];
  for (const tab of candidates) {
    if ((await send(tab.id, 'ping'))?.status === 'ready') ready.push(tab);
  }
  if (!ready.length) {
    return {status: 'WRONG_PAGE', message: '请打开微盟后台。若插件刚安装或更新，请刷新微盟页面后重试。'};
  }
  // The portal may be in the foreground. Never guess between multiple background accounts.
  const targets = ready.length === 1 ? ready : ready.filter(tab => tab.active);
  if (targets.length !== 1) {
    return {status: 'incomplete', message: '请只保留一个要读取的微盟页面后重试。'};
  }
  return readWeimobPage(await send(targets[0].id, 'read'));
}

export default {
  namespace,
  requiresDeviceBinding: false,
  siteOrigins,
  sites: [{id: 'columbia-weimob', label: 'Columbia 微盟后台', origins: siteOrigins}],
  handleMessage
};

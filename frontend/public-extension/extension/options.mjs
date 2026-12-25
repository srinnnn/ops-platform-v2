import {createDeviceClient, createSiteAccessClient} from './sdk/index.mjs';

const device = createDeviceClient();
const messages = {
  empty: ['本机尚未登记', '请登记本机，再到中台核对设备名称并确认连接。'],
  approving: ['等待本人确认', '请在中台核对设备名称并确认连接。需要时可重新打开确认页。'],
  active: ['正在核实设备', '已保存登记，等待中台确认连接。'],
  connected: ['设备已连接', '中台已收到本机的连接信息。'],
  uncertain: ['登记结果待确认', '请核实原申请，勿重复登记。'],
  paused: ['已暂停本机连接', '仍保留本机登记，可随时恢复连接。'],
  switched: ['使用人已变更', '已隐藏原登记。请由原使用人登录中台后核实连接。'],
  restricted: ['设备已暂停使用', '请联系管理员核实设备状态。'],
  offline: ['连接暂未确认', '原登记已保留，浏览器运行时会自动重试。请检查网络。'],
  denied: ['登记已失效或授权被拒绝', '已停止连接，无法确认中台是否已撤销登记。请核实权限，再清除本机记录。'],
  revoked: ['已解除登记', '中台已撤销登记，本机记录已清除。换人前请先退出工作台。'],
  revoking: ['解除结果待确认', '已暂停连接。请核实原登记，不要重复操作。'],
  cleared: ['已清除本机记录', '未请求撤销中台登记。换人前请先退出工作台。'],
  clearing: ['中台已解除登记', '本机记录尚未清除，请继续清除后再连接。'],
  clearFailed: ['本机记录未清除', '请检查本机存储是否可用，再重试清除。'],
  upgrade: ['设备登记需要更新', '已停止旧版连接。请核实原登记、解除后再重新连接。'],
  unavailable: ['暂时无法核实', '请重新读取本机状态，勿重复登记。']
};
const labels = {
  clear: '清除本机记录', cancel: '放弃本次连接', connect: '登记本机', check: '核实状态',
  pause: '暂停连接', resume: '恢复连接', revoke: '解除登记', view: '重新读取'
};
const actions = {
  switched: [], upgrade: ['revoke'], empty: ['connect'], approving: ['check', 'connect', 'cancel'],
  active: ['check', 'pause', 'revoke'], paused: ['resume', 'revoke'], denied: ['clear'],
  clearing: ['clear'], revoking: ['check'], unknown: ['view']
};
const byId = id => document.getElementById(id);
const access = createSiteAccessClient();

function siteRow(site) {
  const row = document.createElement('div');
  const status = document.createElement('p');
  const button = document.createElement('button');
  function render() {
    status.textContent = site.label + ' · ' + (site.granted ? '已授权' : '未授权');
    button.textContent = (site.granted ? '检查授权' : '授权访问') + ' · ' + site.label;
  }
  button.onclick = async () => {
    button.disabled = true;
    try {
      const next = site.granted ? (await access.list()).find(item => item.id === site.id)
        : await access.request(site.id);
      if (!next) throw Error();
      site = next;
      render();
    } catch {
      status.textContent = site.label + ' · 暂时无法核实权限，请重新打开扩展选项。';
    } finally {
      button.disabled = false;
    }
  };
  render();
  row.append(status, button);
  return row;
}

async function showSites() {
  try {
    const sites = await access.list();
    if (!sites.length) return;
    byId('site-list').replaceChildren(...sites.map(siteRow));
  } catch {
    byId('site-list').textContent = '暂时无法读取网站权限，请重新打开扩展选项。';
  }
  byId('sites').hidden = false;
}
const dialog = document.querySelector('dialog');
const time = value => value ? new Date(value).toLocaleString('zh-CN', {hour12: false}) : '未确认';
const unavailable = {state: 'unavailable', mode: 'unknown'};
let current, confirmation, busy = false, generation = 0;

function buttonFor(action, view) {
  const button = document.createElement('button');
  button.textContent = action === 'connect' && view.mode === 'approving' ? '打开确认页' : labels[action];
  const destructive = action === 'revoke' || action === 'clear';
  if (destructive) button.className = 'danger';
  button.onclick = () => {
    if (busy || dialog.open || current.handle !== view.handle ||
        current.mode !== view.mode || current.pending !== view.pending) return;
    if (!destructive) return update(action);
    confirmation = {action, handle: view.handle, generation};
    byId('confirm-title').textContent = labels[action] + '？';
    dialog.querySelector('.danger').textContent = labels[action];
    byId('confirm').textContent = action === 'revoke'
      ? '将停止此浏览器的连接并撤销「' + view.name + '」的登记。再次连接需要重新确认。'
      : view.mode === 'clearing' ? '中台已确认解除。本次仅清除剩余的本机记录。'
        : '只清除本机登记，不会撤销中台登记。';
    dialog.returnValue = 'cancel';
    dialog.showModal();
  };
  return button;
}

function show(view) {
  if (!Object.hasOwn(messages, view.state) || !Object.hasOwn(actions, view.mode)) view = unavailable;
  const previous = current;
  current = view;
  [byId('title').textContent, byId('detail').textContent] = messages[view.state];
  byId('device-info').hidden = !view.name;
  byId('name').textContent = view.name || '';
  byId('device-scope').textContent = !view.expires ? '等待确认' : view.scheduled ? '已同意定时连接' : '本次登录';
  byId('heartbeat').textContent = time(view.heartbeat);
  byId('expires').textContent = time(view.expires);
  if (previous && previous.handle === view.handle && previous.mode === view.mode && previous.pending === view.pending) return;
  const available = view.pending ? ['check'] : actions[view.mode];
  byId('actions').replaceChildren(...available.map(action => buttonFor(action, view)));
}

async function update(action = 'view') {
  if (busy || dialog.open) return;
  busy = true;
  const controls = document.querySelectorAll('#actions button');
  if (action !== 'view') controls.forEach(button => { button.disabled = true; });
  const initial = generation;
  try {
    const view = await device[action](current?.handle);
    if (generation === initial) show(view);
  } catch {
    if (generation === initial) show(unavailable);
  } finally {
    busy = false;
    controls.forEach(button => { button.disabled = false; });
  }
}

dialog.onclose = () => {
  const expected = confirmation;
  confirmation = undefined;
  byId('confirm').textContent = '';
  if (dialog.returnValue === 'confirm' && expected?.generation === generation && expected.handle === current.handle) {
    void update(expected.action);
  }
};
const unsubscribe = device.onChange(() => {
  generation++;
  confirmation = undefined;
  if (dialog.open) dialog.close('cancel');
  byId('confirm').textContent = '';
  show({state: 'switched', mode: 'switched'});
  void update();
});
void update();
void showSites();
const timer = setInterval(() => {
  if (['approving', 'active', 'switched'].includes(current?.mode)) void update();
}, 3000);
window.addEventListener('pagehide', () => {
  generation++;
  clearInterval(timer);
  unsubscribe();
}, {once: true});

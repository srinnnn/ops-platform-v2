import {merchant} from './merchant.mjs';
import {transfer} from './transport.mjs';

const stores = [
  ['mini_program', '小程序', 'https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary'],
  ['wechat_shop', '微信小店', 'https://store.weixin.qq.com/shop/goods/list'],
];

export async function collect(task, tabs, report, exchange = transfer) {
  const {task_id, standard_sha256, codes} = task;
  async function execute(mode, fields = {}) {
    return Promise.all(stores.map(async ([channel], i) => {
      const args = [channel, task.channel_shops[channel], {task_id,standard_sha256,codes}, mode, fields[channel] ?? null];
      const [reply] = await chrome.scripting.executeScript({target:{tabId:tabs[i]}, func:merchant, args});
      if (reply?.result?.channel !== channel) throw Error('请检查两个渠道登录和店铺');
      return reply.result;
    }));
  }
  report('正在读取小程序和微信小店的商品目录，请保持两个商品页面打开。');
  const index = await execute('index');
  report('已读取两个渠道，正在向中台确认本次需要回传的字段。');
  const fields = await exchange(task_id, 'collector_plan',
    {format:'rituals-source-index-v1',task_id,standard_sha256,captures:index});
  report('中台已确认取数范围，正在回传商品资料。');
  const captures = await execute('select', fields);
  const receipt = await exchange(task_id, 'collector_capture', {task_id,standard_sha256,captures});
  if (receipt?.task_id !== task_id || !(receipt.received || receipt.pending)) throw Error('回执待确认');
  await exchange(task_id, 'collector_finish');
  report(receipt.pending ? '回传结果待确认。员工机正在核对原任务，请勿重复提交。'
    : '两个渠道的资料已回传，请回到原任务查看中台核价结果。');
}

export async function start(task_id, exchange = transfer) {
  const tabs = [];
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    document.getElementById('retry').hidden = true;
    document.getElementById('status').textContent =
      '采集已中断，回传结果待确认。请保留原任务，在中台查看进度，勿重复提交。';
    try { await exchange(task_id, 'collector_abort'); } catch { /* The worker also enforces a deadline. */ }
  };
  const removed = tabId => { if (tabs.includes(tabId)) void stop(); };
  chrome.tabs.onRemoved.addListener(removed);
  window.addEventListener('pagehide', stop);
  try {
    await run(task_id, tabs, () => stopped, async (...args) => {
      if (stopped) throw Error('采集已中断');
      return exchange(...args);
    });
  } catch {
    await stop();
  } finally {
    chrome.tabs.onRemoved.removeListener(removed);
    window.removeEventListener('pagehide', stop);
  }
}

async function run(task_id, tabs, stopped, exchange) {
  const status = document.getElementById('status'), retry = document.getElementById('retry');
  const report = message => { status.textContent = message; };
  const task = await exchange(task_id, 'collector_context');
  if (task?.task_id !== task_id) throw Error('任务归属不符');
  for (const [,,url] of stores) {
    if (stopped()) return;
    const page = await chrome.tabs.create({url,active:false});
    tabs.push(page.id);
  }
  const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
  report('正在检查小程序和微信小店的登录状态。');
  for (;;) {
    await delay(2000);
    if (stopped()) return;
    let ready = true;
    for (const [i, [channel,label,url]] of stores.entries()) {
      const tabId = tabs[i];
      let state;
      try {
        const [reply] = await chrome.scripting.executeScript({
          target:{tabId}, func:merchant, args:[channel,task.channel_shops[channel],{},'check',null]});
        state = reply?.result?.state;
      } catch { /* The tab can be on an external login page. */ }
      if (stopped()) return;
      if (state === 'failed') throw Error('渠道读取失败');
      if (state === 'ready') continue;
      ready = false;
      report(state === 'mismatch'
        ? label + '店铺与任务不符。请在对应页面切换至授权店铺，微信小店只保留一家。尚未上传商品资料。'
        : '请在新打开的' + label + '页面登录。返回商品列表后将自动继续。');
      retry.hidden = false;
      const refresh = await Promise.race([delay(5000),new Promise(resolve => {retry.onclick = () => resolve(true);})]);
      if (stopped()) return;
      if (refresh) await chrome.tabs.update(tabId,{url});
      break;
    }
    if (ready) break;
  }
  retry.hidden = true;
  await exchange(task_id, 'collector_context');
  await collect(task, tabs, report, exchange);
}

if (typeof document !== 'undefined') {
  const id = new URL(location.href).searchParams.get('p4_task');
  if (/^[0-9a-f]{32}$/.test(id)) void start(id);
}

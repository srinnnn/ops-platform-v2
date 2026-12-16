// Collector-only adaptation of the supplied 2.1.4.6 reader.
import {runAutomation} from './automation.mjs';
import {ExtensionBrowser} from './browser-bridge.js';
import {NetworkReader} from './network-reader.mjs';
import {TaobaoAdapter} from './taobao-adapter.mjs';
import {validateDateRange} from './date-range.mjs';
import {statuses} from './fields.mjs';


const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function currentShop() {
  if (!['work.taobao.com','myseller.taobao.com'].includes(location.hostname) ||
      location.protocol !== 'https:') return '';
  const ids = new Set([...document.querySelectorAll(
    'header[data-shop-id],header [data-shop-id],[data-current-shop-id],body[data-shop-id]'
  )].filter(node => node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden')
    .map(node => node.dataset.currentShopId || node.dataset.shopId));
  return ids.size === 1 ? [...ids][0] : '';
}

async function run(plan) {
  const range = validateDateRange({start: plan.start_date, end: plan.end_date});
  if (!plan.statuses.length || plan.statuses.some(s => !statuses.includes(s))) throw Error();
  globalThis.progress = '请在千牛完成登录，核对店铺后会自动开始采集。';
  const work = await chrome.tabs.create({url:'https://work.taobao.com/'});
  const network = new NetworkReader();
  const browser = new ExtensionBrowser(network, () => {});
  let page;
  for (let i = 0; i < 300; ++i) {
    const tab = await chrome.tabs.get(work.id);
    if (tab.status === 'complete' && /^https:\/\/(work|myseller)\.taobao\.com\//.test(tab.url || '')) {
      page = await browser.attach(tab);
      const shop = await page.evaluate(currentShop).catch(() => '');
      if (shop && shop !== plan.shop_id) throw Error();
      if (shop) break;
    }
    await delay(1000);
  }
  async function verifyShop(listPage) {
    if (listPage && listPage !== page && await listPage.evaluate(currentShop) !== plan.shop_id) throw Error('列表店铺未确认');
    if (!page || await page.evaluate(currentShop) !== plan.shop_id) throw Error();
    return plan.shop_id;
  }
  const shop_id = await verifyShop();
  const adapter = new TaobaoAdapter(browser, network, () => {});
  adapter.dateRange = range;
  const job = {selectedStatuses:plan.statuses,completedStatuses:[],processed:[],issues:[]};
  const records = [], commission = [], coverage = [];
  await runAutomation(adapter, job, {
    shouldStop: () => false,
    onProgress: (state, index) => {
      globalThis.progress = '正在读取淘宝直播报名 · ' + state + ' · 第 ' + index + ' 页';
    },
    onCheckpoint: verifyShop,
    onRecord: async ({meta, rows, notApplicable, expectedCount, expectedIds}) => {
      const {productId, marketingId, activity, status} = meta;
      const entry = {productId, marketingId, activity, status};
      if (notApplicable) { commission.push(entry); return; }
      if (!rows.length || rows.length !== expectedCount || !Array.isArray(expectedIds)) {
        throw Error('商品规格资料不完整，未能核实全部报名价格。');
      }
      coverage.push({productId, marketingId, expectedCount, expectedIds});
      for (const row of rows) {
        records.push({...entry,skuId:row.skuId || '', spec:row.spec, singleSku:row.singleSku === true,
          price:row.price ?? null, time:new Date().toISOString()});
      }
    },
  });
  if (!job.complete || network.blockedCount) throw Error();
  return {...plan,shop_id,shop_after:await verifyShop(),channel:'淘宝直播',
    completedStatuses:job.completedStatuses, scanSummary:job.scanSummary, records, commission, coverage};
}

globalThis.startCollection = plan => {
  if (globalThis.collectionState) throw Error();
  globalThis.collectionState = 'RUNNING';
  run(plan).then(facts => {
    globalThis.capture = facts;
    globalThis.collectionState = 'COMPLETE';
    globalThis.progress = '采集结束，正在回传中台核对。';
  }).catch(() => {
    globalThis.progress = '未能确认店铺或完整报名资料，已停止采集。请在中台查看任务状态。';
    globalThis.collectionState = 'FAILED';
  });
};

import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import collector from '../collector.mjs';
import {QN_ORIGIN, QN_EXPECTED_SHOP, verifyQnShop} from '../qn-api.mjs';
import {OMS_ORIGIN, OMS_EXPECTED_SHOP, OMS_SHOP_CODE, verifyOmsShop} from '../oms-api.mjs';

const assembly = JSON.parse(readFileSync(new URL('../assembly.json', import.meta.url)));
const moduleSpec = assembly.modules[0];
const {namespace} = collector;
const itemId = '123456789';
const omsItem = {
  id: '6ad968a7f0474d5a56c7717e', spDocNo: 'PM261020132176', shopName: OMS_EXPECTED_SHOP,
  shopCode: OMS_SHOP_CODE, spInfoTimeSlotList: [], token: 'private'
};

// Run the actual classic scripts in manifest order, with the worker on the other side.
function page(origin, response) {
  const shop = origin === QN_ORIGIN ? QN_EXPECTED_SHOP : OMS_EXPECTED_SHOP;
  const node = {dataset: {currentShop: shop}, getClientRects: () => [1], closest: () => null};
  const document = {
    body: {innerText: ''},
    querySelectorAll(selector) {
      if (selector.includes('[data-current-shop]')) return [node];
      if (selector.includes('[role="alert"]') && this.body.innerText === '请先登录')
        return [{...node, innerText: this.body.innerText}];
      return [];
    }
  };
  let listener;
  const runtime = {
    id: 'extension', getManifest: () => assembly,
    onMessage: {addListener(fn) { listener = fn; }}
  };
  const calls = [];
  const location = {origin, pathname: '/'};
  const window = {};
  window.top = window;
  const context = vm.createContext({
    chrome: {runtime}, document, window, location, AbortSignal,
    async fetch(url, options) {
      calls.push({url, options});
      return Response.json(typeof response === 'function' ? response() : response);
    }
  });
  const script = moduleSpec.content_scripts.find(entry => entry.matches.includes(origin + '/*'));
  for (const file of script.js)
    vm.runInContext(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), context, {filename: file});
  function send(message, sender = {id: runtime.id}) {
    return new Promise(resolve => {
      if (!listener({namespace, ...message}, sender, reply => resolve(structuredClone(reply)))) resolve();
    });
  }
  return {runtime, calls, send, document, location, node};
}

test('站点、装配权限与店铺严格匹配', () => {
  assert.deepEqual(collector.sites.flatMap(site => site.origins), moduleSpec.optional_host_permissions);
  assert.equal(moduleSpec.namespace, namespace);
  assert.throws(() => verifyQnShop(QN_EXPECTED_SHOP, QN_ORIGIN + '.invalid'), {code: 'WRONG_SHOP'});
  assert.throws(() => verifyOmsShop(OMS_EXPECTED_SHOP, 'invalid'), {code: 'WRONG_SHOP'});
});

for (const origin of [QN_ORIGIN, OMS_ORIGIN]) {
  const qn = origin === QN_ORIGIN;
  const action = qn ? 'qn.gifts' : 'oms.searchSpInfoList';
  const success = qn
    ? {success: true, model: {curPage: 1, pageSize: 10, totalCount: 0, totalPage: 0, hasNextPage: false, dataList: []}}
    : {isSuccess: true, data: {size: 20, start: 0, count: 0, items: []}};

  test(origin + ' 跳过休眠、未注入、旧版本和错店页签，仅向有效顶层文档发一次查询', async t => {
    const {runtime, send, calls} = page(origin, success);
    const events = [];
    const tabs = {
      async query({url}) {
        assert.deepEqual(url, [origin + '/*']);
        return [1, 2, 3, 4, 5].map(id => ({id, discarded: id === 1, url: origin + '/'}));
      },
      async sendMessage(id, msg, options) {
        events.push([id, msg.action]);
        assert.equal(options.frameId, 0);
        if (id === 2) throw Error('no receiver');
        if (id === 3) return {namespace, ok: true, version: '0.3.0'};
        if (id === 4) return {...await send(msg), shop: '非目标店铺'};
        return send(msg);
      }
    };
    globalThis.chrome = {runtime, tabs, permissions: {contains: async () => true}};
    t.after(() => { delete globalThis.chrome; });
    const result = await collector.handleMessage({action});
    assert.equal(result.ok, true);
    assert.deepEqual(events, [[2, 'ping'], [3, 'ping'], [4, 'ping'], [5, 'ping'], [5, action]]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.credentials, 'include');
    assert.equal(calls[0].options.redirect, 'manual');
    assert.deepEqual(result.data.activities, []);
    globalThis.chrome.permissions.contains = async () => false;
    assert.equal((await collector.handleMessage({action})).code, 'ACCESS_REQUIRED');
    assert.equal(calls.length, 1);
  });

  test(origin + ' 来源、会话、店名与切店保护', async () => {
    const tab = page(origin, () => {
      tab.node.dataset.currentShop = '非目标店铺';
      return success;
    });
    const message = {action, page: qn ? 1 : 0};
    assert.equal(await tab.send(message, {id: 'foreign'}), undefined);
    tab.location.origin += '.invalid';
    assert.equal((await tab.send(message)).code, 'WRONG_SHOP');
    tab.location.origin = origin;
    tab.document.body.innerText = '请先登录';
    assert.equal((await tab.send(message)).code, 'LOGIN_REQUIRED');
    tab.document.body.innerText = tab.node.dataset.currentShop;
    tab.node.dataset.currentShop += '分店';
    assert.equal((await tab.send(message)).code, 'WRONG_SHOP');
    tab.node.dataset.currentShop = tab.document.body.innerText;
    if (!qn) {
      tab.node.dataset.shopCode = 'invalid';
      assert.equal((await tab.send(message)).code, 'WRONG_SHOP');
      tab.node.dataset.shopCode = OMS_SHOP_CODE;
    }
    assert.equal(tab.calls.length, 0);
    assert.equal((await tab.send(message)).code, 'WRONG_SHOP');
    assert.equal(tab.calls.length, 1);
  });

  test(origin + ' 拒绝越界请求、非法分页和失效会话，不回显后台原文', async () => {
    const tab = page(origin, {msg: 'SESSION_EXPIRED private'});
    for (const msg of [{action: 'unknown'}, {action, page: 101}, {action, page: 1.5}, {action, page: -1}]) {
      assert.equal((await tab.send(msg)).code, 'INVALID_QUERY');
      assert.equal((await collector.handleMessage({action: msg.action, payload: msg})).code, 'INVALID_QUERY');
    }
    assert.equal(tab.calls.length, 0);
    const query = {action, page: qn ? 1 : 0};
    const error = await tab.send(query);
    assert.equal(error.code, 'LOGIN_REQUIRED');
    assert.doesNotMatch(JSON.stringify(error), /private/);
    const invalid = structuredClone(success);
    if (qn) invalid.model.totalCount = 1;
    else invalid.data.start = 20;
    assert.equal((await page(origin, invalid).send(query)).code, 'INVALID_RESPONSE');
  });
}

test('千牛优惠券和商品买赠只取活动字段', async () => {
  const model = {curPage: 1, pageSize: 10, totalCount: 1, totalPage: 1, hasNextPage: false};
  const row = {
    activityId: '123456', name: '试用装', statusDesc: {value: 'APPLING', label: '有效'},
    startTime: 1000, endTime: 2000, promotionLevel: 3, promotionName: 'tmallItemFreeGift', url: 'private'
  };
  const tab = page(QN_ORIGIN, {success: true, model});
  model.dataList = [row];
  const gifts = await tab.send({action: 'qn.gifts', page: 1});
  assert.equal(gifts.data.activities[0].activity_id, row.activityId);
  assert.equal(tab.calls[0].url, 'https://shell.mkt.taobao.com/unified/itemFreeGift/getActivities');
  model.dataList = [{
    ...row, feature: {activityId: row.activityId, toolId: '86244001', participateRange: '1', calculateLevel: '2'},
    couponType: 1, subType: 0, templateCode: row.activityId, effectiveTimeMode: 'FIXED_START_END_TIME',
    timeMode: '0', totalCount: 50, applyCount: 10, spreadStartTime: 100, spreadEndTime: 200,
    amountYuan: '15', startFeeYuan: '100', token: 'private'
  }];
  const coupons = await tab.send({action: 'qn.coupons', page: 1, itemId});
  assert.equal(coupons.data.coupons[0].amount, '15');
  assert.equal(tab.calls[1].url, 'https://shell.mkt.taobao.com/coupon/getActivities');
  assert.deepEqual(JSON.parse(tab.calls[1].options.body).itemIds, [itemId]);
  assert.doesNotMatch(JSON.stringify([coupons, gifts]), /private/);
});

test('千牛按商品取当前普惠券后价，拒绝重复 SKU 和不匹配的商品', async () => {
  const sku = {
    skuId: '3456789', skuOriginPrice: '99', actPrice: '89', currentCommonPredictPrice: '79.90',
    currentPromotionDiscountDetails: [], extCurrentPromotionDiscountDetails: [], token: 'private'
  };
  const model = {itemId, canShow: true, skuPresent: true, promotionSkuInfos: [sku]};
  const tab = page(QN_ORIGIN, {success: true, model});
  const msg = {action: 'qn.price', itemId};
  assert.equal((await tab.send({...msg, itemId: '123456&'})).code, 'INVALID_QUERY');
  const reply = await tab.send(msg);
  assert.equal(reply.data.skus[0].price, '79.90');
  assert.doesNotMatch(JSON.stringify(reply), /private/);
  assert.equal(tab.calls[0].url, 'https://shell.mkt.taobao.com/oneclick/getSkuList?itemId=' + itemId);
  assert.equal(tab.calls[0].options.method, 'GET');
  assert.equal((await tab.send({...msg, itemId: '999999'})).code, 'INVALID_RESPONSE');
  model.promotionSkuInfos.push(sku);
  assert.equal((await tab.send(msg)).code, 'INVALID_RESPONSE');
});

test('OMS 列表与详情核对店铺和活动，嵌套回执仅含业务字段', async () => {
  const data = {count: 21, size: 20, start: 20, items: [omsItem]};
  const tab = page(OMS_ORIGIN, {isSuccess: true, data});
  const msg = {action: 'oms.searchSpInfoList', page: 1};
  const list = await tab.send(msg);
  assert.equal(tab.calls[0].url, 'https://api-oms4.baozun.com/oms4/sp/searchSpInfoList');
  assert.deepEqual(JSON.parse(tab.calls[0].options.body).page, {size: 20, start: 20, skip: 20});
  assert.equal(list.data.activities[0].id, omsItem.id);
  data.items = [{...omsItem, shopCode: 'invalid'}];
  assert.equal((await tab.send(msg)).code, 'WRONG_SHOP');
  const sku = {skuCode: 'BR0001', qty: 1, token: 'private'};
  const detail = {...omsItem, spRuleList: [{spGiftList: [{spGiftSkuList: [sku]}]}]};
  const second = page(OMS_ORIGIN, {isSuccess: true, data: detail});
  const query = {action: 'oms.searchSingleSpInfo', ...omsItem};
  assert.equal((await second.send({...query, shopCode: 'invalid'})).code, 'WRONG_SHOP');
  assert.equal(second.calls.length, 0);
  const reply = await second.send(query);
  assert.equal(second.calls[0].url, 'https://api-oms4.baozun.com/oms4/sp/searchSingleSpInfo');
  assert.equal(reply.data.spRuleList[0].spGiftList[0].spGiftSkuList[0].skuCode, sku.skuCode);
  assert.doesNotMatch(JSON.stringify([list, reply, second.calls]), /private/);
  detail.spDocNo = 'PM12345678';
  assert.equal((await second.send(query)).code, 'INVALID_RESPONSE');
  detail.spDocNo = omsItem.spDocNo;
  sku.skuCode = {token: 'private'};
  assert.equal((await second.send(query)).code, 'INVALID_RESPONSE');
});

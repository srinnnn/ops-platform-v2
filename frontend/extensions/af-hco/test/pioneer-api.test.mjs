import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {connectPioneer, listUrl, productUrl, pioneer, origins} from '../pioneer-api.mjs';
import collector from '../collector.mjs';

const script = readFileSync(new URL('../pioneer-content.js', import.meta.url), 'utf8');
const sender = {id: 'worker'};
const shop = 'ANF0S01';
const payload = {brand: 'ANF', activityId: 'P001'};
const rpc = (action, data = {}, tabId = 7) =>
  collector.handleMessage({namespace: collector.namespace, action, payload: data}, {tabId});

function page(fetch, origin = pioneer, top = true) {
  let listener;
  const window = {};
  window.top = top ? window : {};
  const runtime = {id: sender.id, onMessage: {addListener(fn) { listener = fn; }}};
  runInNewContext(script, {window, location: {origin}, chrome: {runtime}, fetch, AbortController});
  return listener;
}

function browser(t, fetch, granted = true) {
  const listener = page(fetch);
  globalThis.chrome = {
    permissions: {async contains(sites) { assert.deepEqual(sites.origins, origins); return granted; }},
    tabs: {
      async query({url}) { assert.equal(url, pioneer + '/*'); return [{id: 9, url: pioneer + '/'}]; },
      async sendMessage(tabId, message, options) {
        assert.equal(tabId, 9);
        assert.deepEqual(options, {frameId: 0});
        return new Promise(resolve => {
          if (!listener(message, sender, resolve)) resolve(undefined);
        });
      }
    }
  };
  t.after(() => { delete globalThis.chrome; });
}

const success = data => ({ok: true, status: 200, json: async () => ({success: true, data})});
const detail = {
  tenantCode: 'ANF', baseInfo: {bizId: 'P001', storeCode: shop},
  baseLimit: {limitStoreCode: true, storeCode: shop, stores: [{storeCode: shop}]}
};

test('就绪探测只接受后台发给 Pioneer 顶层页的纯 ping，不发网络请求', () => {
  let calls = 0;
  const listener = page(() => { calls++; });
  const ping = {kind: 'af-hco-pioneer', id: 'probe', ping: true};
  assert.equal(page(assert.fail, pioneer, false), undefined);
  assert.equal(page(assert.fail, pioneer + '.invalid'), undefined);
  assert.equal(listener(ping, {id: 'other'}, assert.fail), false);
  assert.equal(listener(ping, {...sender, tab: {id: 9}}, assert.fail), false);
  for (const extra of [{kind: 'other'}, {id: 1}, {url: listUrl, shop}, {cancel: true}, {extra: true}]) {
    assert.equal(listener({...ping, ...extra}, sender, assert.fail), false);
  }
  let reply;
  assert.equal(listener(ping, sender, value => { reply = structuredClone(value); }), true);
  assert.deepEqual(reply, {ok: true});
  assert.equal(calls, 0);
});

test('优先探测活跃页，跳过休眠、跳转中、未注入和未就绪的页，查询始终绑定首个就绪页', async t => {
  browser(t, async () => success(detail));
  const url = pioneer + '/';
  chrome.tabs.query = async () => [
    {id: 8, url}, {id: 1, url, active: true, discarded: true},
    {id: 2, url, active: true, pendingUrl: url}, {id: '3', url, active: true},
    {id: 4, url, active: true}, {id: 5, url, active: true}, {id: 9, url, active: true}
  ];
  const send = chrome.tabs.sendMessage;
  const messages = [];
  chrome.tabs.sendMessage = async (tabId, message, options) => {
    messages.push({tabId, message, options});
    if (tabId === 4) throw Error('Receiving end does not exist.');
    if (tabId === 5) return {ok: 'true'};
    return send(tabId, message, options);
  };
  const api = await connectPioneer(shop);
  await api.detail('P001');
  await api.request(listUrl, {});
  assert.deepEqual(messages.map(({tabId}) => tabId), [4, 5, 9, 9, 9]);
  for (const {message, options} of messages.slice(0, 3)) {
    assert.deepEqual(options, {frameId: 0});
    assert.equal(typeof message.id, 'string');
    assert.deepEqual(message, {kind: 'af-hco-pioneer', id: message.id, ping: true});
  }
});

test('候选页全部未注入或无应答时提示刷新，只有休眠页时提示打开', async t => {
  browser(t, assert.fail);
  const url = pioneer + '/';
  chrome.tabs.query = async () => [{id: 1, url}, {id: 2, url}];
  const probes = [];
  chrome.tabs.sendMessage = async tabId => {
    probes.push(tabId);
    if (tabId === 1) throw Error('Receiving end does not exist.');
  };
  await assert.rejects(connectPioneer(shop), {message: '请刷新已打开的 Pioneer 页面后再核对。'});
  chrome.tabs.query = async () => [{id: 3, url, discarded: true}];
  await assert.rejects(connectPioneer(shop), {message: '请打开 Pioneer 并登录后再核对。'});
  assert.deepEqual(probes, [1, 2]);
});

test('仅 Pioneer 顶层页面接收来自插件后台的三种查询', async t => {
  assert.equal(page(assert.fail, pioneer, false), undefined);
  assert.equal(page(assert.fail, pioneer + '.invalid'), undefined);
  const listener = page(assert.fail);
  const msg = {kind: 'af-hco-pioneer', shop, url: listUrl, id: 'one'};
  assert.equal(listener(msg, {id: 'other'}), false);
  assert.equal(listener(msg, {...sender, tab: {id: 1}}), false);
  let calls = 0;
  browser(t, async (url, options) => {
    calls++;
    assert.equal(options.method, 'POST');
    assert.equal(options.credentials, 'include');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.headers.storecode, shop);
    return success(detail);
  });
  const api = await connectPioneer(shop);
  for (const url of [listUrl + '?action=write', productUrl + '/edit', listUrl.replace('/list', '/close'),
    listUrl.replace('https:', 'http:'), listUrl.replace('unexapi', 'pioneer'), 'P001', [listUrl]]) {
    assert.equal(listener({...msg, url}, sender), false);
    await assert.rejects(api.request(url, {}), /仅允许/);
  }
  await assert.rejects(api.detail('list'), /编号/);
  assert.equal(calls, 0);
  await api.request(listUrl, {});
  await api.request(productUrl, {});
  await api.detail('P001');
  assert.equal(calls, 3);
});

test('权限不足或未打开 Pioneer 时不请求授权、不发送查询', async t => {
  browser(t, assert.fail, false);
  chrome.tabs.query = assert.fail;
  await assert.rejects(connectPioneer(shop), /授权/);
  await assert.rejects(connectPioneer('invalid'), /店铺/);
  chrome.permissions.contains = async () => true;
  chrome.tabs.query = async () => [{id: 1, url: pioneer + '.invalid/'}];
  await assert.rejects(connectPioneer(shop), /打开/);
});

test('401、403、业务失败与跨店详情立即终止，无重试', async t => {
  const responses = [{status: 401}, {status: 403}, {status: 500}, success(null),
    success({...detail, tenantCode: 'unknown'})];
  browser(t, async () => responses.shift());
  const api = await connectPioneer(shop);
  await assert.rejects(api.detail('P001'), {code: 'LOGIN_REQUIRED'});
  await assert.rejects(api.detail('P001'), {code: 'SHOP_FORBIDDEN'});
  await assert.rejects(api.detail('P001'), /查询失败/);
  await assert.rejects(api.detail('P001'), /查询失败/);
  await assert.rejects(api.detail('P001'), /店铺/);
  assert.equal(responses.length, 0);
});

test('采集入口在查询前拒绝越权动作、非法参数与非预期上下文', async () => {
  assert.deepEqual(await rpc('ping'), {ok: true});
  assert.equal(collector.requiresDeviceBinding, false);
  assert.deepEqual(collector.sites[0].origins, origins);
  await assert.rejects(collector.handleMessage({namespace: 'unknown', action: 'ping'}, {tabId: 7}), /有效/);
  await assert.rejects(rpc('write', payload), /有效/);
  await assert.rejects(rpc('status', {}, -1), /有效/);
  await assert.rejects(rpc('preflight', {...payload, url: listUrl}), /有效/);
  await assert.rejects(rpc('startReview', {...payload, brand: 'AF'}), /品牌/);
  for (const activityId of [123, ['P1'], 'P', 'p1', 'P' + '0'.repeat(80), 'P1/edit']) {
    await assert.rejects(rpc('preflight', {...payload, activityId}), /编号/);
  }
});

test('从 startReview 经顶层内容脚本读完两次快照及首尾页，再返回结果', async t => {
  const row = {
    bizId: 'P001', cusServiceId: 'P001', status: 2, finalStatus: 6, promotionType: 2,
    limitStoreCodes: [shop], subType: 'ITEM_ACTIVITY',
    beginTime: '2020-01-01 00:00:00 +0800', endTime: '2099-12-31 23:59:59 +0800'
  };
  const info = {
    ...row, storeCode: shop, beginTime: row.beginTime.slice(0, 19), endTime: row.endTime.slice(0, 19),
    displayTag: '', sharable: true, shareType: 'PRICE', lastModifyTime: row.beginTime,
    extensionInfo: JSON.stringify({rangeType: 'SELECTOR', filterExcludeSpu: false, showExcludeFilter: false,
      selectedExcludeSpuCode: [], excludeSpuCode: [], excludeOriginSpuCode: [],
      excludeBrandSkuCode: [], excludeExternalSkuCode: []})
  };
  const limit = {...detail.baseLimit, limitAll: false, limitCategory: true, categories: [{categoryId: 'CAT1'}],
    displayRange: ['specify_category'], excludeItems: {}};
  const detailUrl = listUrl.replace(/list$/, 'P001');
  const calls = [];
  browser(t, async (url, {body}) => {
    calls.push(url);
    if (url === listUrl) return success({total: 1, content: [row]});
    if (url === detailUrl) return success({...detail, baseInfo: info, baseLimit: limit});
    const query = JSON.parse(body);
    assert.deepEqual(query.storeCode, [shop]);
    assert.equal(query.conditionRoot.conditions[0].conditions[0].conditions[0].value, 'CAT1');
    return success({count: 1, results: [{spuCode: '00001'}]});
  });
  const result = await rpc('startReview', payload);
  assert.deepEqual(calls, [listUrl, detailUrl, productUrl, productUrl, listUrl, detailUrl]);
  assert.deepEqual(result.first_codes, ['00001']);
  assert.equal(result.evidence.target.deadline_status, 'ORIGINAL');
  assert.equal((await rpc('status')).running, false);
  info.cusServiceId = 'P002';
  assert.deepEqual(await rpc('preflight', payload), {ok: false, reason: 'ID_MISMATCH'});
});

test('按中台标签页隔离任务，同页不重复启动，停止可中断异步请求并释放任务', async t => {
  let notify;
  const started = new Promise(resolve => { notify = resolve; });
  browser(t, (url, {signal}) => {
    if (url !== listUrl) return success(detail);
    notify(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  const pending = rpc('startReview', payload);
  const signal = await started;
  assert.equal((await rpc('status')).running, true);
  assert.equal((await rpc('status', {}, 8)).running, false);
  await assert.rejects(rpc('startReview', payload), /正在采集/);
  await assert.rejects(rpc('stopReview', {...payload, activityId: 'P2'}), /不一致/);
  await rpc('stopReview', {}, 8);
  assert.equal(signal.aborted, false);
  assert.deepEqual(await rpc('preflight', payload, 8), {ok: true});
  await rpc('stopReview');
  await assert.rejects(pending, {name: 'AbortError'});
  assert.equal(signal.aborted, true);
  assert.equal((await rpc('status')).running, false);
  assert.deepEqual(await rpc('preflight', payload), {ok: true});
});

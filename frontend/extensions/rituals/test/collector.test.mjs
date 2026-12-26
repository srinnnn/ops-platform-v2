import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import collector, {createWechatAccountReader, pickReadyTab} from '../collector.mjs';
import {readAccountPage, WECHAT_ACCOUNT_URL} from '../account-dom.mjs';
import {WECHAT_GOODS_PATH, WECHAT_ORIGIN} from '../wechat-api.mjs';
import {WEISAS_ORIGIN} from '../weisas-api.mjs';

const {namespace} = collector;
const shops = {mini_program: '118', wechat_shop: 'wx1234567890abcdef'};
const goods = WECHAT_ORIGIN + WECHAT_GOODS_PATH;
const style = el => ({display: 'block', visibility: 'visible', opacity: el.opacity ?? '1'});
function el(text, children = []) {
  const node = {nodeType: 1, tagName: 'SPAN', innerText: text, childNodes: children, getClientRects: () => [{}]};
  for (const child of children) child.parentElement = node;
  return node;
}
function row(label, value) {
  const cells = [el(label), el(value)];
  return {...el('', cells), cells};
}
function accountDoc(banners = [], extra = []) {
  return {querySelectorAll: selector => selector === 'tr' ? [
    row('商户号', 'wx0000000000000000'), row('微信小店ID', shops.wechat_shop),
    row('店铺名称', '旗舰店'), ...extra
  ] : banners};
}

test('visible notices take priority over identity, hidden fields and separate blocks do not', () => {
  const read = doc => readAccountPage(doc, {href: WECHAT_ACCOUNT_URL}, style);
  for (const [start, end, error] of [
    ['请扫码', '登录', 'LOGIN'], ['登录已', '失效', 'LOGIN'], ['安全', '验证', 'ACCESS'],
    ['操作过于', '频繁', 'LIMIT']
  ]) assert.deepEqual(read(accountDoc([el('', [el(start), el(end)])])), {error});
  const hidden = Object.assign(el('', [el('无权限')]), {opacity: '0'});
  const duplicate = row('微信小店ID', 'wx0000000000000000');
  duplicate.cells[1].opacity = '0';
  assert.equal(read(accountDoc([hidden, el('操作'), el('频繁')], [duplicate])).data.shop[0].id, shops.wechat_shop);
  assert.deepEqual(read(accountDoc([], [row('店铺名称', '旗舰店')])), {error: 'SHOP'});
  assert.deepEqual(read({querySelectorAll: () => []}), {error: 'SHOP'});
});

function event() {
  const listeners = new Set();
  return {addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn),
    emit: (...args) => listeners.forEach(fn => fn(...args)), listeners};
}

// Execute exactly the classic scripts listed in the assembly, with no module loader in the page.
function page(script, url, document, fetch, MutationObserver) {
  let handle;
  const runtime = {id: 'test', onMessage: {addListener: fn => { handle = fn; }}};
  const window = {};
  window.top = window;
  runInNewContext(readFileSync(new URL('../' + script, import.meta.url), 'utf8'), {
    window, document, location: new URL(url), getComputedStyle: style, chrome: {runtime},
    fetch, URLSearchParams, AbortSignal, btoa, atob, MutationObserver, setTimeout, clearTimeout,
    localStorage: {getItem: () => btoa(JSON.stringify('local-only'))}
  });
  return (msg, id = 'test') => new Promise(resolve => {
    if (handle(msg, {id}, result => resolve(structuredClone(result))) !== true) resolve(undefined);
  });
}

function browser(t, denied = true) {
  const calls = [], removed = [], replies = [];
  const miniUrl = WEISAS_ORIGIN + '/newframe/';
  const pages = [
    page('weisas-content.js', miniUrl, {}, async (url, init) => {
      calls.push(url);
      assert.equal(init.headers.Authorization, 'local-only');
      const data = url.includes('/store/detail') ? {id: 118, name: '商城'} :
        url.includes('/user/info') ? {id: 21} : {paginator: {page: 1, totalCount: 0, totalPages: 0}, list: []};
      return Response.json({statusCode: '100010', data, extra: 'local-only'});
    }),
    page('wechat-content.js', goods, {cookie: 'biz_magic=local-only'}, async (url, init) => {
      calls.push(url);
      assert.equal(init.headers.biz_magic, 'local-only');
      return denied ? new Response('local-only', {status: 403, headers: {'Retry-After': '10'}})
        : Response.json({ret: 0, success: true, productList: [], totalNum: 0});
    }),
    page('wechat-content.js', WECHAT_ACCOUNT_URL, accountDoc())
  ];
  const entries = [miniUrl, goods, WECHAT_ACCOUNT_URL].map((url, id) =>
    ({id, url, status: 'complete', windowId: 8, incognito: false, active: id === 1}));
  const tabs = {
    onActivated: event(), onUpdated: event(),
    query: async ({url}) => entries.filter(tab => tab.url.startsWith(url.slice(0, -1))),
    get: async id => entries[id],
    create: async opts => {
      assert.deepEqual(opts, {windowId: 8, url: WECHAT_ACCOUNT_URL, active: false});
      return entries[2];
    },
    remove: async id => { removed.push(id); },
    async sendMessage(id, message) {
      const reply = await pages[id](message);
      replies.push(reply);
      return reply;
    }
  };
  const permissions = {contains: async () => true};
  globalThis.chrome = {permissions, tabs};
  t.after(() => { delete globalThis.chrome; });
  return {pages, entries, tabs, permissions, removed, calls, replies};
}

test('classic scripts ignore foreign messages and cannot issue arbitrary requests', async t => {
  const {pages, calls} = browser(t);
  for (const send of pages) {
    assert.equal(await send({namespace, action: 'ping'}, 'other'), undefined);
    assert.equal(await send({namespace: 'other', action: 'ping'}), undefined);
    assert.equal(await send({namespace, action: 'fetch', url: goods}), undefined);
    assert.equal((await send({namespace, action: 'ping'})).ready, true);
  }
  assert.equal((await pages[1]({namespace, action: 'products', args: {page: 1, codes: []}})).ok, false);
  assert.equal((await pages[2]({namespace, action: 'products', args: {page: 1, codes: ['1105678']}})).ok, false);
  assert.equal(calls.length, 0);
});

test('wait for initial account rendering only, fail closed if identity then disappears', async () => {
  const doc = {querySelectorAll: () => []};
  let disconnected = false;
  class Observer {
    constructor(notify) { this.notify = notify; }
    observe() {
      Object.assign(doc, accountDoc());
      this.notify();
    }
    disconnect() { disconnected = true; }
  }
  const send = page('wechat-content.js', WECHAT_ACCOUNT_URL, doc, undefined, Observer);
  const message = {namespace, action: 'readAccount'};
  assert.equal((await send(message)).data.shop[0].id, shops.wechat_shop);
  assert.equal(disconnected, true);
  doc.querySelectorAll = () => [];
  assert.equal((await send(message)).error, 'SHOP');
});

test('permission checks and busy guard precede merchant reads, preflight checks both identities', async t => {
  const {permissions, removed, calls} = browser(t);
  const preflight = () => collector.handleMessage({action: 'preflight', payload: {channel_shops: shops}});
  permissions.contains = async () => false;
  assert.equal((await preflight()).reason, 'SITE_PERMISSION_REQUIRED');
  assert.equal(calls.length, 0);
  permissions.contains = async () => true;
  const pending = preflight();
  assert.equal((await preflight()).reason, 'BUSY');
  assert.deepEqual(await pending, {ok: true});
  assert.equal(calls.length, 2);
  assert.deepEqual(removed, [2]);
});

test('direct module RPC preserves the refusal and never returns partial data or page secrets', async t => {
  const {calls, removed, replies} = browser(t);
  const codes = {mini_program: ['1105678'], wechat_shop: ['1105678']};
  const result = await collector.handleMessage({action: 'collect', payload: {channel_shops: shops, codes}});
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ACCESS');
  assert.equal(result.issue, 'FORBIDDEN');
  assert.equal(result.stage, 'products');
  assert.equal(result.channel, 'wechat_shop');
  assert.ok(result.retryAt > Date.now());
  assert.equal(result.captures, undefined);
  assert.equal(calls.filter(url => url.startsWith(WECHAT_ORIGIN)).length, 1);
  assert.deepEqual(removed, [2]);
  assert.doesNotMatch(JSON.stringify([replies, result]), /local-only/);
});

test('two complete empty results are distinct from a refused query', async t => {
  const {calls, removed, replies} = browser(t, false);
  const codes = {mini_program: ['1105678'], wechat_shop: ['1105679']};
  const result = await collector.handleMessage({action: 'collect', payload: {channel_shops: shops, codes}});
  assert.equal(result.ok, true);
  assert.equal(result.captures.length, 2);
  for (const capture of result.captures) {
    assert.deepEqual(capture.requested_codes, codes[capture.channel]);
    assert.deepEqual(capture.before, capture.after);
    assert.equal(capture.before[0].total, 0);
  }
  assert.equal(calls.filter(url => url.startsWith(WECHAT_ORIGIN)).length, 2);
  assert.deepEqual(removed, [2]);
  assert.doesNotMatch(JSON.stringify([replies, result]), /local-only/);
});

test('activation before tabs.create resolves still hands control to the user', async t => {
  const {tabs, entries, removed} = browser(t);
  tabs.create = async () => {
    tabs.onActivated.emit({tabId: 2});
    tabs.onActivated.emit({tabId: 1});
    return entries[2];
  };
  const reader = createWechatAccountReader({tabs}, entries[1], namespace);
  assert.equal((await reader.read()).ok, false);
  await reader.close();
  assert.deepEqual(removed, []);
});

test('skip pending URLs and stale tabs, stop on account navigation even when it returns', async t => {
  const {tabs, entries, removed} = browser(t);
  const probed = [];
  const goodsTab = entries[1];
  const fake = {query: async () => [{...goodsTab, id: 3, pendingUrl: goods}, {...goodsTab, id: 4}, goodsTab],
    sendMessage: async id => { probed.push(id); return {ok: true, ready: id === 1}; }};
  const picked = await pickReadyTab({tabs: fake}, WECHAT_ORIGIN + '/*', /^\/shop\/goods\/list$/, namespace);
  assert.equal(picked.tab.id, 1);
  assert.deepEqual(probed, [4, 1]);
  const reader = createWechatAccountReader({tabs}, goodsTab, namespace);
  assert.equal((await reader.read()).ok, true);
  tabs.onUpdated.emit(2, {url: goods});
  tabs.onUpdated.emit(2, {url: WECHAT_ACCOUNT_URL});
  assert.equal(reader.signal.aborted, true);
  assert.equal((await reader.read()).ok, false);
  await reader.close();
  assert.deepEqual(removed, []);
  assert.equal(tabs.onUpdated.listeners.size + tabs.onActivated.listeners.size, 0);
});

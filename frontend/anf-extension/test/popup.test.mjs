import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {setImmediate as settled} from 'node:timers/promises';
import {runInNewContext} from 'node:vm';
import {channels} from '../extension/merchant-access.mjs';
import {readMerchantContext} from '../extension/merchant-context.mjs';

const {JSDOM} = createRequire(new URL('../../frontend/package.json', import.meta.url))('jsdom');
const root = new URL('../extension/', import.meta.url);
const source = file => readFileSync(new URL(file, root), 'utf8');
const manifest = JSON.parse(source('manifest.json'));
const getURL = path => 'chrome-extension://fixture/' + path;
const portal = 'https://rscsiyu-sit.baozun.com';
let instance = 0;

async function openMerchant(panel) {
  const opened = new Promise(resolve => panel.addEventListener('toggle',resolve,{once:true}));
  panel.querySelector('summary').click();
  await opened;
  await settled();
}

async function popup(t, tab={}, granted=true) {
  const {window} = new JSDOM(source(manifest.action.default_popup), {url: getURL(manifest.action.default_popup)});
  const {document, Option} = window;
  const get = id => document.getElementById(id);
  const actions = () => [...get('actions').querySelectorAll('button')].filter(b => !b.hidden && !b.disabled);
  const build = {version: manifest.version, source_sha256: 'a'.repeat(64)};
  const state = {
    view: {state: 'connected', mode: 'active', name: '模拟设备', handle: 'device-1'},
    messages: [], requests: [], scripts: [], release: {...build}
  };
  const chrome = {
    runtime: {
      getManifest: () => manifest, getURL,
      async sendMessage({action, handle}) {
        state.messages.push({action, handle});
        return structuredClone(state.view);
      }
    },
    permissions: {async request() { return granted; }, async contains() { return granted; }},
    tabs: {async query() {
      return [{id: 11, active: true, status: 'complete', url: 'https://weisas-admin.baozun.com/newframe/#/commodity/price', ...tab}];
    }},
    scripting: {async executeScript({func, args, world, target}) {
      assert.equal(world, 'ISOLATED');
      assert.equal(target.tabId, 11);
      state.scripts.push(func);
      const records = ['99.05', '101'].map((sale_price, i) =>
        ({item_code: 'A', item_id: '1', sku_code: 'A0' + i, sku_id: String(i + 1), sale_price}));
      const result = func.name==='readColumbiaList' ? {status:'preview',count:3,total:9}
        : func === readMerchantContext && args[0]==='columbia' ? {status:'page'}
        : func === readMerchantContext ? {status: 'identified', identity: args[0].toUpperCase() + '旗舰店'}
        : args.at(-1) ? {confirmed: true} : {total: 2, records, more: false, observed: null};
      return [{frameId: 0, documentId: 'merchant', result}];
    }}
  };
  const fetch = async (url, options) => {
    state.requests.push(url);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    const value = url === getURL('build.json') ? build : state.release;
    return {url, ok: true, redirected: false, async text() { return JSON.stringify(value); }};
  };
  // JSDOM does not load extension modules. Use the entry points referenced by
  // the real popup and give each open a fresh module scope and Chrome fixture.
  for (const [key, value] of Object.entries({window, document, Option, chrome, fetch})) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {configurable: true, value});
    t.after(() => prior ? Object.defineProperty(globalThis, key, prior) : delete globalThis[key]);
  }
  t.after(() => window.close());
  for (const script of document.scripts) {
    const file = script.getAttribute('src');
    if (script.type === 'module') await import(new URL(file + '?open=' + ++instance, root));
    else runInNewContext(source(file), {document, chrome, setInterval(fn) { state.tick = fn; }});
  }
  await settled();
  return {window, get, actions, state};
}

test('在弹窗核对随包清单和工作台清单，同版不同内容时阻止误报一致', async t => {
  const {get, state} = await popup(t);
  get('version').querySelector('summary').click();
  assert.ok(get('installed').textContent.includes(manifest.version));
  assert.equal(get('version').querySelector('a').href, portal + '/downloads');
  assert.deepEqual(state.requests, []);
  get('check-version').click();
  await settled();
  assert.deepEqual(state.requests, [getURL('build.json'), portal + '/review-extension.json']);
  assert.match(get('release-state').textContent, /一致/);
  state.release.source_sha256 = 'f'.repeat(64);
  get('check-version').click();
  await settled();
  assert.match(get('release-state').textContent, /内容不同/);
  assert.equal(get('check-version').disabled, false);
});

test('切换品牌清除已核实的店铺与预览结果，重新检查后仅在本机展示销售价', async t => {
  const {window, get, state} = await popup(t);
  await openMerchant(get('merchant'));
  const select = get('channel');
  assert.deepEqual([...select.options].map(option => option.text), channels.map(c => c.label));
  async function choose(brand) {
    select.selectedIndex = channels.findIndex(c => c.brand === brand);
    select.dispatchEvent(new window.Event('change'));
    await settled();
    assert.equal(get('preview').hidden, true);
    assert.equal(get('feedback').textContent, '');
  }
  await choose('bape');
  get('inspect').click();
  await settled();
  assert.match(get('feedback').textContent, /BAPE旗舰店/);
  assert.equal(get('preview').hidden, false);
  await choose('aape');
  get('preview').click();
  await settled();
  assert.equal(state.scripts.length, 1);
  get('inspect').click();
  await settled();
  assert.equal(get('preview').hidden, false);
  get('preview').click();
  assert.equal(select.disabled, true);
  assert.equal(get('stop-preview').hidden, false);
  await new Promise(resolve => {
    const observer = new window.MutationObserver(() => {
      if (!select.disabled) { observer.disconnect(); resolve(); }
    });
    observer.observe(select, {attributes: true, attributeFilter: ['disabled']});
  });
  assert.match(get('feedback').textContent, /AAPE旗舰店.*2 条.*99\.05 至 101\.00 元.*未上传/);
  assert.equal(get('preview').hidden, true);
  assert.equal(get('stop-preview').hidden, true);
  await choose('bape');
  assert.deepEqual(state.requests, []);
  assert.deepEqual(state.messages.map(m => m.action), ['view']);
});

test('停收未确认时只显示重新确认停收和解除登记，重试仍使用原登记', async t => {
  const {get, actions, state} = await popup(t);
  const labels = () => actions().map(b => b.textContent);
  assert.match(get('title').textContent, /已连接/);
  Object.assign(state.view, {state: 'pauseUnconfirmed', mode: 'pauseUnconfirmed'});
  actions().find(b => b.textContent === '暂停连接').click();
  await settled();
  assert.match(get('detail').textContent, /未确认停止接单/);
  assert.deepEqual(labels(), ['重新确认停收', '解除登记']);
  Object.assign(state.view, {state: 'paused', mode: 'paused'});
  actions()[0].click();
  await settled();
  assert.deepEqual(state.messages.slice(1), Array(2).fill({action: 'pause', handle: 'device-1'}));
  assert.deepEqual(labels(), ['恢复连接', '解除登记']);
});

test('仅在连接有效且 Rapido 等待本人登录时展示登录入口，离线或转人工复核后隐藏', async t => {
  const {get, state} = await popup(t);
  assert.equal(get('login').hidden, true);
  state.view.coupon = 'login';
  state.tick();
  await settled();
  assert.equal(get('login').hidden, false);
  assert.equal(get('login').href, 'https://innoadmin.innourl.cn/inno/bonus.php?from=pre');
  assert.match(get('title').textContent, /等待本人登录/);
  state.view.state = 'offline';
  state.tick();
  await settled();
  assert.equal(get('login').hidden, true);
  Object.assign(state.view, {state: 'connected', coupon: 'review', reviewed: {done: 2, total: 3}});
  state.tick();
  await settled();
  assert.equal(get('login').hidden, true);
  assert.match(get('detail').textContent, /已复核 2 \/ 3 张/);
  assert.deepEqual(state.messages.map(m => m.action), ['view', 'view', 'view', 'view']);
});

for(const [brand,tab,granted] of [
  ['rituals',{title:'RITUALS旗舰店-智慧商城'},true],
  ['columbia',{url:'https://master.weimob.com/'},true],
  ['biore',{url:'https://qn.taobao.com/home.htm/coupon'},false]
])test('打开检查面板时只推荐已授权业务，不自动读页面 '+brand,async t=>{
  const {window,get,state}=await popup(t,tab,granted);
  const panel=get('merchant');
  await openMerchant(panel);
  assert.equal(state.scripts.length,0);
  assert.equal(get('inspect').disabled,!granted);
  assert.equal(get('channel').selectedIndex,granted?channels.findIndex(c=>c.brand===brand):-1);
  if(!granted)return;
  get('inspect').click();
  await settled();
  if(brand==='columbia') {
    assert.match(get('feedback').textContent,/本页已核对 3 张.*共 9 张.*尚未核实店铺/);
    assert.equal(get('preview').hidden,true);
  } else {
    assert.equal(get('preview').hidden,false);
    get('channel').selectedIndex=channels.findIndex(c=>c.host==='store.weixin.qq.com');
    get('channel').dispatchEvent(new window.Event('change'));
    await settled();
    get('inspect').click();
    await settled();
    assert.equal(get('preview').hidden,true);
  }
  assert.deepEqual(state.requests,[]);
});

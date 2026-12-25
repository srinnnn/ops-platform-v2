import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import * as sdk from '@ops-platform/plugin-sdk';
import {vault} from '../vault.mjs';

const origin = 'https://rscsiyu-sit.baozun.com';

// A structured-clone store and asynchronous transaction completion exercise
// the actual extension code without loading a real Chrome profile.
function indexedStorage() {
  const rows = new Map();
  return {
    open() {
      const request = { result: {
        createObjectStore() {}, close() {},
        transaction() {
          const objectStore = {
            get(key) { return { result: structuredClone(rows.get(key)) }; },
            put(value, key) { rows.set(key, structuredClone(value)); return { result: key }; },
            delete(key) { rows.delete(key); return {}; }
          };
          const tx = { objectStore: () => objectStore };
          queueMicrotask(() => tx.oncomplete());
          return tx;
        }
      }};
      queueMicrotask(() => { request.onupgradeneeded(); request.onsuccess(); });
      return request;
    }
  };
}

function event() {
  const listeners = new Set();
  return {
    listeners,
    addListener: listener => listeners.add(listener),
    removeListener: listener => listeners.delete(listener),
    emit: (...args) => { for (const listener of listeners) listener(...args); }
  };
}

test('安装后仅接受同一扩展的顶层选项页操作，重启后恢复原定时器', async t => {
  const alarms = new Map(), opened = [], calls = [];
  const getURL = file => 'chrome-extension://fixture/' + file;
  const page = getURL('options.html');
  const sender = {id: 'fixture', url: page, frameId: 0, tab: {id: 5, url: page}};
  const onMessage = event();
  const deliver = (message, from, reply) => [...onMessage.listeners][0](message, from, reply);
  const runtime = {
    id: sender.id, onMessage, getURL, onStartup: event(), onInstalled: event(),
    getManifest: () => ({version: '1.2.0', options_ui: {page: 'options.html', open_in_tab: true}}),
    sendMessage(message) {
      if (message.kind === 'workstation-device-changed') {
        onMessage.emit(message, {id: sender.id}, assert.fail);
        return Promise.resolve();
      }
      return new Promise(resolve => {
        if (!deliver(message, sender, resolve)) resolve(undefined);
      });
    }
  };
  const browser = {
    runtime, tabs: {create: async ({url}) => opened.push(url)},
    alarms: {
      onAlarm: event(), get: async name => alarms.get(name),
      create: async (name, options) => alarms.set(name, options),
      clear: async name => alarms.delete(name)
    }
  };
  globalThis.indexedDB = indexedStorage();
  t.after(() => {delete globalThis.indexedDB;});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({url, options});
    return {url, status: 404, text: async () => JSON.stringify({error: {code: 'DEVICE_BINDING_NOT_READY'}})};
  });
  assert.deepEqual(Object.keys(sdk).sort(), [
    'checkRelease', 'compareRelease', 'createDeviceClient', 'createSiteAccessClient', 'installPortalBridge', 'installWorker'
  ]);
  sdk.installWorker(browser);
  sdk.installWorker(browser);
  assert.equal(onMessage.listeners.size, 1);
  const client = sdk.createDeviceClient(runtime);
  runtime.onInstalled.emit();
  assert.equal((await client.view()).mode, 'empty');
  assert.equal(alarms.size, 0);
  const control = {kind: 'ops-device-control-v1', action: 'connect'};
  for (const rogue of [
    {...sender, id: 'another'}, {...sender, frameId: 1}, {...sender, tab: undefined},
    {...sender, url: getURL('popup.html')}, {...sender, tab: {...sender.tab, pendingUrl: 'about:blank'}},
    {...sender, url: origin + '/', tab: {id: 1, url: origin + '/'}}
  ]) assert.equal(deliver(control, rogue, assert.fail), false);
  for (const message of [
    {...control, action: 'tick'}, {...control, action: 'owner'}, {...control, url: 'https://example.invalid'},
    {...control, handle: 123}, {action: 'revoke'}
  ]) assert.equal(deliver(message, sender, assert.fail), false);
  const fromPortal = {id: 'fixture', origin, url: origin + '/', frameId: 0, tab: {id: 1, url: origin + '/'}};
  const owner = {kind: 'ops-device-owner-v1', employee_id: 'account.one'};
  assert.equal(deliver({...owner, employee_id: '_invalid'}, fromPortal, assert.fail), false);
  assert.equal(deliver(owner, sender, assert.fail), false);
  assert.equal(deliver(owner, {...fromPortal, frameId: 1}, assert.fail), false);
  assert.equal(deliver({...owner, action: 'connect'}, fromPortal, assert.fail), false);
  assert.deepEqual(await new Promise(resolve => deliver(owner, fromPortal, resolve)), {ok: true});
  const approval = await client.connect();
  assert.equal(approval.state, 'approving');
  assert.equal(opened.length, 1);
  assert.deepEqual([...alarms.values()], [{periodInMinutes: 0.5}]);
  assert.equal(calls.length, 0);
  alarms.clear();
  runtime.onStartup.emit();
  await client.view();
  assert.equal(alarms.size, 1);
  browser.alarms.onAlarm.emit({name: 'other'});
  browser.alarms.onAlarm.emit({name: [...alarms.keys()][0]});
  await client.view();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.body, calls[1].options.body);
  assert.equal(calls[0].options.credentials, 'omit');
  let notifications = 0;
  const unsubscribe = client.onChange(() => {notifications++;});
  const other = {...owner, employee_id: 'account.two'};
  assert.deepEqual(await new Promise(resolve => deliver(other, fromPortal, resolve)), {ok: true});
  assert.equal(notifications, 1);
  unsubscribe();
  assert.equal(onMessage.listeners.size, 1);
  assert.deepEqual(await client.cancel(approval.handle), {state: 'switched', mode: 'switched'});
  assert.equal(alarms.size, 0);
});

test('采集只接收中台顶层消息，异常不影响其他模块或暂停中的登记', async t => {
  const runtime = {
    id: 'fixture', onMessage: event(), onStartup: event(), onInstalled: event(),
    getURL: file => 'chrome-extension://fixture/' + file,
    getManifest: () => ({version: '0.3.0', options_ui: {page: 'options.html', open_in_tab: true}})
  };
  const browser = {runtime, alarms: {onAlarm: event(), get: async () => undefined}};
  const handler = {namespace: 'demo', async handleMessage(request, context) { return {request, context}; }};
  for (const modules of [[handler, handler], [{...handler, namespace: 'A'}], [{namespace: 'demo'}]])
    assert.throws(() => sdk.installWorker(browser, {modules}), /INVALID_OR_DUPLICATE_COLLECTOR_MODULE/);
  sdk.installWorker(browser, {modules: [
    handler, {...handler, namespace: 'bound', requiresDeviceBinding: true},
    {namespace: 'broken', handleMessage() { throw Error('private'); }}
  ]});
  const receive = [...runtime.onMessage.listeners][0];
  const sender = {id: runtime.id, origin, frameId: 0, url: origin + '/', tab: {id: 7, url: origin + '/'}};
  const message = {kind: 'ops-collector-rpc-v1', namespace: 'demo', action: 'pause', payload: {id: 2}};
  for (const from of [{...sender, frameId: 1}, {...sender, origin: origin + '.invalid'}, {...sender, id: 'other'}])
    assert.equal(receive(message, from, assert.fail), false);
  for (const fields of [{namespace: 'other'}, {handle: 'x'}, {kind: 'ops-device-control-v1'}, {action: ''}])
    assert.equal(receive({...message, ...fields}, sender, assert.fail), false);
  const send = namespace => new Promise(resolve => {
    assert.equal(receive({...message, namespace}, sender, resolve), true);
  });
  const expected = {ok: true, data: {
    request: {namespace: 'demo', action: 'pause', payload: {id: 2}}, context: {origin, tabId: 7}
  }};
  assert.deepEqual(await send('demo'), expected);
  globalThis.indexedDB = indexedStorage();
  t.after(() => {delete globalThis.indexedDB;});
  const paused = {
    schema: 1, mode: 'paused', version: '0.3.0', offset: 0, handle: 'current', name: 'Chrome 浏览器 123abc',
    binding: {origin, employee_id: 'user', resource_id: 'demo', resource_generation: 1,
      expires_at: new Date(Date.now() + 3600000).toISOString(),
      device_bearer: 'opsr.' + 'a'.repeat(32) + '.' + 'A'.repeat(43)}
  };
  await vault.save(paused);
  assert.deepEqual(await send('bound'), {ok: false, error: 'DEVICE_BINDING_REQUIRED'});
  assert.deepEqual(await send('broken'), {ok: false, error: 'MODULE_EXECUTION_FAILED'});
  assert.deepEqual(await send('demo'), expected);
  assert.deepEqual(await vault.load(), paused);
});

test('中台脚本只在指定来源顶层核对本人，不采信页面身份或迟到的回包', async () => {
  const code = await readFile(new URL('../portal.js', import.meta.url), 'utf8');
  const events = {}, replies = [], sent = [], calls = [];
  const window = {addEventListener: (name, callback) => {events[name] = callback;}};
  const context = {
    window, location: {origin}, AbortController, setTimeout, clearTimeout,
    setInterval: () => 1, clearInterval: () => {},
    chrome: {runtime: {sendMessage: message => sent.push(message)}},
    fetch: async (url, options) => {
      calls.push({url, options});
      const me = await replies.shift();
      return {url, status: 200, json: async () => me};
    }
  };
  vm.runInNewContext(code, context);
  window.top = window;
  vm.runInNewContext(code, {...context, location: {origin: 'https://example.invalid'}});
  assert.equal(calls.length, 0);
  const me = {status: 'ACTIVE', employee_id: 'current.user', name: 'not-forwarded'};
  replies.push(me);
  vm.runInNewContext(code, context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls[0].url, origin + '/api/core/v1/me');
  assert.equal(calls[0].options.credentials, 'same-origin');
  assert.equal(calls[0].options.redirect, 'error');
  assert.deepEqual(structuredClone(sent), [{kind: 'ops-device-owner-v1', employee_id: 'current.user'}]);
  replies.push({...me, employee_id: '-invalid'});
  await events.focus();
  replies.push({...me, status: 'INACTIVE'});
  events['portal-auth-confirmed']({detail: {employee_id: 'forged'}});
  await new Promise(resolve => setImmediate(resolve));
  let resolveLate;
  replies.push(new Promise(resolve => {resolveLate = resolve;}));
  const checking = events.focus();
  events.pagehide();
  resolveLate(me);
  await checking;
  assert.equal(sent.length, 1);
});

test('版本核对要求同一宿主版本和源码摘要，缺失或请求转向都不能显示最新', async t => {
  const release = {version: '1.2.0', source_sha256: 'a'.repeat(64)};
  const compare = row => sdk.compareRelease(release, {...release, ...row}, release.version);
  assert.equal(compare({}), 'current');
  assert.equal(compare({version: '1.10.0'}), 'newer');
  assert.equal(compare({version: '1.1.99'}), 'older');
  assert.equal(compare({source_sha256: 'b'.repeat(64)}), 'different');
  assert.equal(compare({source_sha256: 'bad'}), 'unknown');
  assert.equal(compare({version: '1.2.1-preview'}), 'unknown');
  assert.equal(sdk.compareRelease(release, release, '2.0.0'), 'unknown');
  const runtime = {getURL: name => 'chrome-extension://fixture/' + name, getManifest: () => ({version: release.version})};
  const calls = [];
  let redirected = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({url, options});
    return {url, status: 200, redirected, text: async () => JSON.stringify(release)};
  });
  assert.equal(await sdk.checkRelease(runtime), 'current');
  assert.deepEqual(calls.map(call => call.url), [runtime.getURL('build.json'), origin + '/review-extension.json']);
  assert.ok(calls.every(call => call.options.credentials === 'omit' && call.options.redirect === 'error'));
  redirected = true;
  assert.equal(await sdk.checkRelease(runtime), 'unknown');
});

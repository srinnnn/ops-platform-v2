import test from 'node:test';
import assert from 'node:assert/strict';
import manifest from '../extension/manifest.json' with {type:'json'};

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

test('worker restores a missing 30-second alarm and only accepts top-level extension options controls', async t => {
  const listeners = {}, tabs = [], alarms = new Map(), calls = [];
  const listen = event => ({ addListener: listener => { listeners[event] = listener; } });
  const getURL = name => 'chrome-extension://fixture/' + name;
  globalThis.indexedDB = indexedStorage();
  globalThis.chrome = {
    alarms: {
      onAlarm: listen('alarm'), get: async name => alarms.get(name), clear: async name => alarms.delete(name),
      create: async (name, options) => alarms.set(name, options)
    },
    runtime: {
      id: 'fixture', getURL, getManifest: () => ({ version: manifest.version }),
      onConnect: listen('port'), onStartup: listen('startup'), onInstalled: listen('install'), onMessage: listen('message')
    },
    tabs: { onRemoved:listen('removed'), create: async ({ url }) => tabs.push(url) }
  };
  t.after(() => { delete globalThis.chrome; delete globalThis.indexedDB; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    return { url, status: 404, text: async () => JSON.stringify({ error: { code: 'DEVICE_BINDING_NOT_READY' } }) };
  });
  await import('../extension/worker.mjs');
  const url = getURL(manifest.options_ui.page);
  const sender = { id: 'fixture', url, frameId: 0, tab: {id: 1, url} };
  const command = (action, handle) => new Promise(resolve => {
    assert.equal(listeners.message({ action, handle }, sender, resolve), true);
  });
  listeners.install();
  assert.equal((await command('view')).mode, 'empty');
  assert.equal(alarms.size, 0);
  for (const rogue of [{ ...sender, id: 'another' }, { ...sender, url: 'https://untrusted.invalid/' },
    { ...sender, frameId: 1 }, { ...sender, tab: undefined }, { ...sender, url: getURL('popup.html') },
    { ...sender, tab: {id: 1, url: 'https://untrusted.invalid/'} },
    { ...sender, tab: {...sender.tab, pendingUrl: 'https://untrusted.invalid/'} }])
    assert.equal(listeners.message({ action: 'connect' }, rogue, assert.fail), false);
  assert.equal(listeners.message({ action: 'tick' }, sender, assert.fail), false);
  assert.equal(listeners.message({ action: 'connect' }, { ...sender, tab: { id: 1 } }, assert.fail), false);
  const disconnect = t.mock.fn();
  listeners.port({ name: 'anf-portal', sender, disconnect });
  assert.equal(disconnect.mock.callCount(), 1);
  const approval = await command('connect');
  assert.equal(tabs.length, 1);
  assert.equal(approval.mode, 'approving');
  assert.deepEqual([...alarms.values()], [{ periodInMinutes: 0.5 }]);
  assert.equal(calls.length, 0);
  alarms.clear();
  listeners.startup();
  assert.equal((await command('view')).state, 'approving');
  assert.equal(alarms.size, 1);
  assert.equal(calls.length, 1);
  listeners.alarm({ name: 'unrelated' });
  listeners.alarm({ name: [...alarms.keys()][0] });
  await command('view');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.body, calls[1].options.body);
  assert.equal(calls[1].options.credentials, 'omit');
  assert.equal(tabs.length, 1);
});

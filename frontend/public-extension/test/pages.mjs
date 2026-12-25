// Exercise the actual modules from the candidate ZIP, with synthetic browser events.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {posix as path} from 'node:path';
import vm from 'node:vm';
import {setImmediate as flush} from 'node:timers/promises';

const archive = JSON.parse(readFileSync(0, 'utf8'));
const manifest = JSON.parse(archive['manifest.json']);
const local = 'chrome-extension://fixture/';
const runtime = {
  id: 'fixture', getManifest: () => manifest, getURL: name => local + name,
  onMessage: {addListener(fn) { this.listener = fn; }, removeListener() { this.listener = undefined; }}
};
async function mount(name, overrides) {
  const nodes = {};
  for (const match of archive[name + '.html'].matchAll(/ id="([^"]+)"/g)) nodes[match[1]] = {dataset: {}};
  const dialog = {
    querySelector: () => ({}), showModal() { this.open = true; },
    close(value) { this.open = false; this.returnValue = value; this.onclose(); }
  };
  const buttons = [];
  if (nodes.sites) {
    nodes.sites.hidden = true;
    nodes['site-list'].replaceChildren = (...rows) => {nodes.sites.rows = rows;};
  }
  if (nodes.actions) nodes.actions.replaceChildren = (...items) => buttons.splice(0, buttons.length, ...items);
  const context = vm.createContext({
    TextEncoder, AbortSignal, chrome: {runtime}, window: {addEventListener() {}},
    document: {getElementById: id => nodes[id], querySelector: () => dialog,
      createElement: () => ({append(...children) { this.children = children; }}), querySelectorAll: () => [...buttons]},
    ...overrides
  });
  const modules = new Map();
  const load = identifier => {
    assert.ok(Object.hasOwn(archive, identifier));
    if (!modules.has(identifier)) {
      modules.set(identifier, new vm.SourceTextModule(archive[identifier], {context, identifier}));
    }
    return modules.get(identifier);
  };
  const entry = load(name + '.mjs');
  await entry.link((spec, parent) => load(path.join(path.dirname(parent.identifier), spec)));
  await entry.evaluate();
  await flush();
  return {nodes, dialog, buttons};
}

let reachable = false;
const popup = await mount('popup', {
  fetch: async (url, options) => {
    assert.equal(options.credentials, 'omit');
    if (url !== local + 'build.json') {
      assert.equal(url, 'https://rscsiyu-sit.baozun.com/review-extension.json');
      if (!reachable) throw new Error('offline');
    }
    return {url, status: 200, text: async () => archive['build.json']};
  }
});
assert.equal(popup.nodes.portal.textContent, '待核实');
reachable = true;
await popup.nodes['check-version'].onclick();
assert.equal(popup.nodes['release-state'].textContent, '当前版本与工作台一致。');
runtime.openOptionsPage = async () => { throw new Error('tab closed'); };
await popup.nodes['open-options'].onclick();
assert.match(popup.nodes['options-error'].textContent, /未能打开/);

let view = {state: 'connected', mode: 'active', name: 'demo', handle: 'only-one'};
const calls = [];
let sites = [];
runtime.sendMessage = async message => {
  if (message.kind === 'ops-site-access-v1') {
    if (message.action === 'list') return {ok: true, data: sites};
    assert.equal(message.action, 'request');
    assert.equal(message.siteId, sites[0].id);
    return {ok: true, data: {...sites[0], granted: true}};
  }
  calls.push(message.action);
  return view;
};
let poll;
const options = await mount('options', {setInterval(fn) { poll = fn; }});
assert.equal(options.nodes.sites.hidden, true);
const click = text => options.buttons.find(b => b.textContent === text).onclick();
const switched = () => runtime.onMessage.listener({kind: 'workstation-device-changed'}, {id: runtime.id});
assert.equal(options.nodes.title.textContent, '设备已连接');
click('解除登记');
assert.equal(options.dialog.open, true);
options.dialog.close('cancel');
assert.deepEqual(calls, ['view']);
click('解除登记');
view = {state: 'switched', mode: 'switched'};
switched();
await flush();
assert.equal(options.dialog.open, false);
assert.equal(options.nodes.confirm.textContent, '');
assert.equal(options.nodes.name.textContent, '');
assert.equal(options.buttons.length, 0);
assert.ok(!calls.includes('revoke'));

view = {state: 'uncertain', mode: 'approving', pending: true, handle: 'resumed'};
poll();
await flush();
assert.deepEqual(options.buttons.map(b => b.textContent), ['核实状态']);
let resolve;
view = new Promise(done => { resolve = done; });
const checking = click('核实状态');
switched();
resolve({state: 'connected', mode: 'active', name: 'previous'});
await checking;
assert.equal(options.nodes.name.textContent, '');
assert.equal(options.nodes.title.textContent, '使用人已变更');
assert.equal(options.buttons.length, 0);

sites = [{id: 'store', label: '示例网站', granted: false}];
const assembled = await mount('options', {setInterval() {}});
assert.equal(assembled.nodes.sites.hidden, false);
const [status, authorize] = assembled.nodes.sites.rows[0].children;
assert.equal(status.textContent, '示例网站 · 未授权');
await authorize.onclick();
assert.equal(status.textContent, '示例网站 · 已授权');
await authorize.onclick();
assert.equal(status.textContent, '示例网站 · 未授权');

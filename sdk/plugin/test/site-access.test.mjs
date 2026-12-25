import test from 'node:test';
import assert from 'node:assert/strict';
import {installWorker, createSiteAccessClient} from '@ops-platform/plugin-sdk';

const site = {id: 'store', label: '示例网站', origins: ['https://shop.example.invalid/*']};
const page = 'chrome-extension://fixture/options.html';
const sender = {id: 'fixture', url: page, frameId: 0, tab: {id: 5, url: page}};

function setup(sites) {
  const requests = [], granted = new Set();
  const event = {addListener() {}};
  let receive;
  const runtime = {
    id: sender.id, onStartup: event, onInstalled: event, getURL: () => page,
    onMessage: {addListener(fn) { receive = fn; }},
    getManifest: () => ({version: '0.3.0', options_ui: {page: 'options.html', open_in_tab: true}}),
    sendMessage: message => new Promise(resolve => { if (!receive(message, sender, resolve)) resolve(); })
  };
  const permissions = {
    contains: async ({origins}) => origins.every(value => granted.has(value)),
    request: async ({origins}) => {
      requests.push(origins);
      if (requests.length === 1) return false;
      origins.forEach(value => granted.add(value));
      return true;
    }
  };
  const modules = [{namespace: 'example', sites, async handleMessage() {}}];
  installWorker({runtime, alarms: {onAlarm: event}, permissions}, {modules});
  return {client: createSiteAccessClient(runtime), requests, receive};
}

test('仅选项页能按登记站点请求权限，拒绝后仍显示未授权', async () => {
  assert.deepEqual(await setup().client.list(), []);
  const {client, requests, receive} = setup([site]);
  assert.ok(Object.isFrozen(client));
  assert.deepEqual(await client.list(), [{...site, granted: false}]);
  await assert.rejects(client.request('other'));
  const message = {kind: 'ops-site-access-v1', action: 'request', siteId: site.id};
  for (const from of [{...sender, frameId: 1}, {...sender, id: 'other'},
    {...sender, url: 'https://example.invalid/', tab: {id: 2, url: 'https://example.invalid/'}}])
    assert.equal(receive(message, from, assert.fail), false);
  assert.equal(requests.length, 0);
  assert.deepEqual(await client.request(site.id), {...site, granted: false});
  assert.deepEqual(await client.request(site.id), {...site, granted: true});
  assert.deepEqual(requests, [site.origins, site.origins]);
  assert.deepEqual(await client.list(), [{...site, granted: true}]);
});

test('拒绝重复站点及非精确 HTTPS 规则', () => {
  assert.throws(() => setup([site, site]), /INVALID_OR_DUPLICATE_SITE/);
  for (const value of ['<all_urls>', '*://*/*', 'http://shop.invalid/*', 'https://*.invalid/*',
    'https://*/*', 'https://user@shop.invalid/*', 'https://shop.invalid/path/*', 'https://a..b/*'])
    assert.throws(() => setup([{...site, origins: [value]}]), /INVALID_OR_DUPLICATE_SITE/);
});

test('选项页在点击时同步申请缓存的域名，弹窗结束后以后台复查结果为准', async () => {
  const events = [];
  const runtime = {
    async sendMessage({kind, action}) {
      assert.equal(kind, 'ops-site-access-v1');
      events.push(action);
      return {ok: true, data: [{...site, origins: [...site.origins], granted: false}]};
    }
  };
  let finish;
  const client = createSiteAccessClient(runtime, {
    request({origins}) {
      events.push(origins);
      return new Promise(resolve => { finish = resolve; });
    }
  });
  await assert.rejects(client.request(site.id));
  assert.deepEqual(events, []);
  const [listed] = await client.list();
  listed.origins[0] = 'https://other.example.invalid/*';
  await assert.rejects(client.request('unknown'));
  const pending = client.request(site.id);
  assert.deepEqual(events, ['list', site.origins]);
  finish(true);
  assert.deepEqual(await pending, {...site, granted: false});
  assert.deepEqual(events, ['list', site.origins, 'list']);
});

test('仅允许最近一次核实的站点，移除或校验失败后不得沿用旧白名单', async () => {
  const registered = {...site, granted: false};
  let data = [registered], prompts = 0;
  const client = createSiteAccessClient({
    async sendMessage({action}) {
      assert.equal(action, 'list');
      return {ok: true, data};
    }
  }, {
    async request() { prompts++; return false; }
  });
  await client.list();
  data = [];
  await assert.rejects(client.request(site.id), /INVALID_SITE_REQUEST/);
  await assert.rejects(client.request(site.id), /INVALID_SITE_REQUEST/);
  for (const invalid of [registered, {...registered, id: 'other', origins: ['https://*/*']}]) {
    data = [registered];
    await client.list();
    data = [registered, invalid];
    await assert.rejects(client.list(), /INVALID_OR_DUPLICATE_SITE/);
    await assert.rejects(client.request(site.id), /INVALID_SITE_REQUEST/);
  }
  assert.equal(prompts, 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import collector from '../collector.mjs';
import {renderContent} from '../build-content.mjs';
import {WEISAS_ORIGIN} from '../weisas-api.mjs';

const source = await readFile(new URL('../weisas-content.js', import.meta.url), 'utf8');
const namespace = collector.namespace;
const expectedOperatorId = '17';
const task = {expectedShopId: '93', taskId: 'task-1', expectedOperatorId};

function load(fetch, {origin = WEISAS_ORIGIN, frame = false} = {}) {
  const window = {};
  window.top = frame ? {} : window;
  let receive;
  const runtime = {id: 'worker', onMessage: {addListener(fn) { receive = fn; }}};
  const localStorage = {getItem: () => btoa(JSON.stringify('test-only'))};
  runInNewContext(source, {window, location: {origin}, chrome: {runtime}, localStorage, fetch,
    crypto, TextDecoder, TextEncoder, btoa, atob, setTimeout, clearTimeout});
  assert.deepEqual(Object.keys(window), ['top']);
  return receive;
}

function fixture() {
  const state = {shopId: 93, operator: 17, submissions: 0, downloads: 0, history: [], requests: []};
  const success = data => Response.json({statusCode: '100010', msg: 'success', data});
  function list(rows, pageSize) {
    return success({list: rows, paginator: {page: 1, pageSize, totalCount: rows.length,
      totalPages: 1, hasNextPage: false}});
  }
  state.receive = load(async (url, init) => {
    const body = init.body && JSON.parse(init.body);
    state.requests.push({url, body, method: init.method, header: init.headers.Authorization});
    switch (url.slice(WEISAS_ORIGIN.length)) {
      case '/api/admin/v1/store/detail': return success({id: state.shopId, name: 'Aape商城'});
      case '/api/admin/v1/user/info?appId=1': return success({id: state.operator});
      case '/api/admin/v1/item/list': return list(body.listStatus === '2' ? [{code: '01', id: 5}] : [], 100);
      case '/api/storeprice/list.json':
        return list([{skuId: 9, skuCode: '001', itemCode: '01', storeSalePrice: '0.55', skuStatus: 1}], 500);
      case '/api/admin/v1/item/batch/export':
        state.submissions++;
        if (state.interrupt) throw Object.assign(Error('test-only'), {code: 'NETWORK_ERROR'});
        return success({});
      case '/api/admin/v1/file/export/page/list': return list(state.history, 10);
      case '/api/admin/v1/file/export/33/download':
        state.downloads++;
        if (state.switchAccount) state.operator++;
        return new Response('PK\x05\x06' + '\0'.repeat(18));
      default: throw Error('Unexpected request');
    }
  });
  state.call = (action, payload = task) => new Promise(resolve => {
    assert.equal(state.receive({namespace, action, payload}, {id: 'worker'}, reply => {
      resolve(structuredClone(reply));
    }), true);
  });
  return state;
}

function record(id) {
  return {id, storeId: 93, userId: 17, eventType: 102, queryContent: '{"storeId":93,"type":2}',
    createTime: new Date().toISOString(), fileName: 'catalog.zip', eventStatus: 3, fileResult: true};
}

test('classic content script matches source and only serves the isolated top frame and extension', async () => {
  assert.equal(source, await renderContent());
  assert.equal(load(null, {frame: true}), undefined);
  assert.equal(load(null, {origin: WEISAS_ORIGIN + '.invalid'}), undefined);
  const {receive} = fixture();
  assert.equal(receive({namespace, action: 'preflight'}, {id: 'other'}), false);
  assert.equal(receive({namespace, action: 'preflight'}, {id: 'worker', tab: {id: 3}}), false);
  assert.equal(receive({namespace: 'other'}, {id: 'worker'}), false);
});

test('worker checks permission, skips discarded and stale tabs, then runs the full collection', async t => {
  const state = fixture();
  const probes = [];
  let permitted = false, checks = 0, tabs = [];
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  globalThis.chrome = {
    permissions: {contains({origins}) {
      assert.deepEqual(origins, [WEISAS_ORIGIN + '/*']);
      checks++;
      return permitted;
    }},
    tabs: {
      query({url}) { assert.equal(url, WEISAS_ORIGIN + '/newframe/*'); return tabs; },
      sendMessage(id, message, options) {
        if (message.action === 'ping') {
          probes.push(id);
          assert.equal(message.payload, undefined);
          if (id === 40) throw Error('No listener');
          if (id === 41) return {ok: false};
        }
        assert.equal(id, 42);
        assert.deepEqual(options, {frameId: 0});
        assert.equal(message.namespace, namespace);
        return state.call(message.action, message.payload);
      },
    },
  };
  const rpc = (action, payload = task) => collector.handleMessage({namespace, action, payload}, {tabId: 2});
  assert.equal((await rpc('status')).code, 'SITE_PERMISSION_REQUIRED');
  permitted = true;
  assert.equal((await rpc('preflight')).code, 'MERCHANT_TAB_REQUIRED');
  tabs = [{id: 38, discarded: true}, {id: 39, pendingUrl: WEISAS_ORIGIN}, {id: 40}, {id: 41}];
  assert.match((await rpc('preflight')).message, /刷新/);
  assert.deepEqual(probes, [40, 41]);
  assert.equal(state.requests.length, 0);
  tabs.push({id: 42}, {id: 43});
  assert.equal((await rpc('status')).operatorId, '17');
  assert.deepEqual(probes, [40, 41, 40, 41, 42]);
  assert.equal(state.requests.length, 2);
  const inv = await rpc('startInventory');
  assert.equal(inv.expectedSkus, 1);
  assert.equal(inv.expectedProducts, 1);
  assert.deepEqual(state.requests.filter(r => r.body).map(r => r.body), [
    ...['2', '1'].map(listStatus => ({page: 1, pageSize: 100, orderList: [{property: 'id', direction: 'DESC'}], listStatus})),
    {page: 1, pageSize: 500}, {page: 1, pageSize: 10, eventType: 102, config: 1},
  ]);
  assert.equal((await rpc('submitExport')).ok, true);
  assert.deepEqual(state.requests.filter(r => r.body).at(-1).body, {type: '2'});
  state.history.push(record(33));
  const result = await rpc('pollExport', {...task, submittedAfter: inv.submittedAfter, baselineIds: inv.baselineIds});
  assert.equal(result.state, 'COMPLETE');
  assert.equal(result.record.id, '33');
  const handle = await rpc('downloadExport', {...task, exportTaskId: '33'});
  assert.equal(handle.size, 22);
  const payload = {...task, transferId: handle.transferId, index: 0};
  const chunk = await rpc('readChunk', payload);
  assert.equal(atob(chunk.dataBase64), 'PK\x05\x06' + '\0'.repeat(18));
  assert.equal(createHash('sha256').update(Buffer.from(chunk.dataBase64, 'base64')).digest('hex'), handle.sha256);
  assert.equal((await rpc('releaseTransfer', payload)).ok, true);
  assert.equal((await rpc('readChunk', payload)).code, 'TRANSFER_EXPIRED');
  assert.equal(checks, 11);
  assert.ok(state.requests.every(r => r.url.startsWith(WEISAS_ORIGIN + '/api/') && r.header === 'test-only'
    && r.method === (r.body ? 'POST' : 'GET')));
  assert.doesNotMatch(JSON.stringify([inv, result, handle, chunk]), /test-only/);
});

test('no replay after a lost response and no download after ambiguity or account change', async () => {
  const state = fixture();
  state.interrupt = true;
  const reply = await state.call('submitExport');
  assert.equal(reply.ok, false);
  assert.doesNotMatch(JSON.stringify(reply), /test-only/);
  assert.equal((await state.call('submitExport')).code, 'EXPORT_UNKNOWN');
  assert.equal(state.submissions, 1);
  const criteria = {...task, submittedAfter: new Date().toISOString(), baselineIds: []};
  const download = () => state.call('downloadExport', {...task, exportTaskId: '33'});
  assert.equal((await download()).code, 'EXPORT_NOT_VERIFIED');
  state.history = [record(33)];
  assert.equal((await state.call('pollExport', criteria)).state, 'COMPLETE');
  state.history.push(record(34));
  assert.equal((await download()).code, 'EXPORT_NOT_VERIFIED');
  assert.equal(state.downloads, 0);
  assert.equal((await state.call('pollExport', criteria)).state, 'AMBIGUOUS');
  state.history.pop();
  assert.equal((await state.call('pollExport', criteria)).state, 'COMPLETE');
  state.switchAccount = true;
  const failed = await download();
  assert.equal(failed.code, 'OPERATOR_CHANGED');
  assert.equal(failed.transferId, undefined);
  assert.equal(state.downloads, 1);
});

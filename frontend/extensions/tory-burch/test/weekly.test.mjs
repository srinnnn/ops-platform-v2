import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import collector from '../collector.mjs';

const job = {action: 'collect', namespace: collector.namespace, task_id: 'a'.repeat(32),
  week_start: '2025-12-28', week_end: '2026-01-03'};
const origin = 'https://youshu.tencent.com';
const project = 'ToryBurch线上精品店';

function source(change = () => {}) {
  const window = {};
  window.top = window;
  const calls = [];
  let listener;
  const location = {origin, href: origin + '/dc/auto/report/page?app_id=9&rId=916&ka_id=12'};
  const chrome = {runtime: {id: 'extension', onMessage: {addListener(fn) { listener = fn; }}}};
  async function fetch(path, options) {
    calls.push(path);
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.redirect, 'error');
    const body = JSON.parse(options.body);
    let result;
    if (path === '/dc/api/getUserInfo') {
      result = {code: 0, data: {kaNmae: project, kaId: 12, ka_id_list: [{ka_id: 12, ka_name: project}]}};
    } else {
      assert.equal(path, '/server/api/widget/get_data');
      assert.deepEqual(JSON.parse(body.where_direct[0].value), [job.week_start, job.week_end]);
      const uv = body.widget_id === 35605880;
      const first = uv ? 128836323 : 128835776;
      const fields = Array.from({length: uv ? 24 : 25}, (_, i) => ({
        widget_field_id: first + i, widget_id: body.widget_id, widget_field_name: String(i),
      }));
      const items = body.paging.page === 1 ? Array.from({length: 7}, (_, day) =>
        Object.fromEntries(fields.map((f, i) => ['w_f_c_' + f.widget_field_id,
          i ? '1' : new Date(Date.parse(job.week_start) + day * 86400000).toISOString().slice(0, 10)]))) : [];
      result = {status_code: 0, data: {fields, items, paging: body.paging}};
    }
    change(result, calls.length);
    return {status: 200, json: async () => result};
  }
  vm.runInNewContext(readFileSync(new URL('../weekly-content.js', import.meta.url), 'utf8'),
    {chrome, window, fetch, URL, location, AbortSignal});
  return {calls, listener, read: payload => new Promise(resolve => listener(payload, {id: 'extension'}, resolve))};
}

test('two read-only widget queries require terminal pages and a stable store', async () => {
  const tab = source();
  const data = await tab.read(job);
  assert.equal(data.uv.total, 7);
  assert.equal(data.paid.terminal_page, 2);
  assert.equal(tab.calls.length, 6);
  assert.equal(tab.listener(job, {id: 'foreign'}, () => assert.fail()), false);
  for (const edit of [
    (result, index) => { if (index === 6) result.data.kaId = 13; },
    (result, index) => { if (index === 2) result.data.items.pop(); },
    (result, index) => { if (index === 3) result.data.paging.page = 1; },
  ]) assert.equal((await source(edit).read(job)).error, 'SOURCE');
  const invalid = source();
  assert.equal((await invalid.read({...job, week_end: '2026-01-04'})).error, 'SOURCE');
  assert.equal(invalid.calls.length, 0);
});

test('only the authorized portal and a verified single report tab can collect', async t => {
  const old = globalThis.chrome;
  t.after(() => { globalThis.chrome = old; });
  const context = {origin: 'https://rscsiyu-sit.baozun.com'};
  const payload = {...job, brand_id: '1'.repeat(32), employee_id: 'owner'};
  const row = {...payload, state: 'PREPARED', application_id: 'p1-tb-channel-weekly',
    execution_contract: 'tory-burch-weekly-v2'};
  t.mock.method(globalThis, 'fetch', async () => ({status: 200, json: async () => row}));
  const run = () => collector.handleMessage({action: 'collect', payload}, context);
  globalThis.chrome = {permissions: {contains: async () => false}};
  assert.equal((await run()).error, 'PERMISSION');
  chrome.permissions.contains = async () => true;
  chrome.tabs = {query: async () => [{id: 1}, {id: 2}]};
  assert.equal((await run()).error, 'TAB');
  chrome.tabs.query = async () => [{id: 1}];
  chrome.tabs.sendMessage = async () => { row.employee_id = 'different'; return {uv: {}, paid: {}}; };
  assert.equal((await run()).error, 'TASK');
});

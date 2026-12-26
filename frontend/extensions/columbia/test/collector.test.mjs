import test from 'node:test';
import assert from 'node:assert/strict';
import collector from '../collector.mjs';

const url = 'https://master.weimob.com/';
const origins = [url + '*'];
const request = {namespace: 'columbia-review', action: 'read'};

async function collect(t, tabs, granted = true) {
  const calls = [];
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  globalThis.chrome = {
    permissions: {async contains(options) {
      assert.deepEqual(options, {origins});
      return granted;
    }},
    tabs: {
      async query(options) {
        assert.ok(granted);
        assert.deepEqual(options, {url: origins});
        return tabs;
      },
      async sendMessage(id, message, options) {
        calls.push([id, message, options]);
        if (id === 2) throw Error('No listener');
        if (id === 3) return {};
        if (message.action === 'ping') return {status: 'ready'};
        return {kind: 'coupon', total: 1, rows: [{key: '81', id: '81', name: '优惠券', extra: '忽略'}]};
      }
    }
  };
  const result = await collector.handleMessage(request);
  return {result, calls};
}

test('SDK 使用可选站点权限，无授权不访问页签，只接受读取', async t => {
  assert.equal(collector.namespace, request.namespace);
  assert.equal(collector.requiresDeviceBinding, false);
  assert.deepEqual(collector.siteOrigins, origins);
  assert.deepEqual(collector.sites[0].origins, origins);
  const {result, calls} = await collect(t, [], false);
  assert.equal(result.status, 'WRONG_PAGE');
  assert.deepEqual(calls, []);
  await assert.rejects(collector.handleMessage({...request, action: 'submit'}), /UNSUPPORTED_ACTION/);
});

test('跳过休眠、跳转、域名不符和旧页签，只读取探测成功的顶层页面', async t => {
  const {result, calls} = await collect(t, [
    {url, id: 1, discarded: true}, {url, id: 2, active: true}, {url, id: 3},
    {url, id: 4, pendingUrl: url}, {url: url + 'list', id: 5},
    {url: url.replace('.com', '.com.invalid'), id: 6}
  ]);
  assert.deepEqual(calls, [[2, 'ping'], [3, 'ping'], [5, 'ping'], [5, 'read']].map(
    ([id, action]) => [id, {...request, action}, {frameId: 0}]));
  assert.deepEqual(result.rows, [{id: '81', name: '优惠券'}]);
});

test('多个可用后台页面没有唯一活动页时不猜测', async t => {
  const {result, calls} = await collect(t, [{url, id: 4}, {url, id: 5}]);
  assert.equal(result.status, 'incomplete');
  assert.deepEqual(calls.map(([, msg]) => msg.action), ['ping', 'ping']);
});

test('多个可用页面只读取唯一活动页', async t => {
  const {calls} = await collect(t, [{url, id: 4}, {url, id: 5, active: true}]);
  assert.deepEqual(calls.filter(([, msg]) => msg.action === 'read').map(([id]) => id), [5]);
});

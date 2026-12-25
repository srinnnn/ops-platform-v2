import test from 'node:test';
import assert from 'node:assert/strict';
import {installPortalBridge} from '@ops-platform/plugin-sdk';

const origin = 'https://rscsiyu-sit.baozun.com';
const request = {kind: 'OPS_WORKSTATION_RPC_V1', requestId: 'r1', namespace: 'demo', action: 'run', payload: '好'};

function setup({child = false, namespaces = ['demo', 'BAD'], send, maxPayloadBytes} = {}) {
  const sent = [], replies = [];
  const targetWindow = {
    addEventListener(name, fn) { this[name] = fn; },
    removeEventListener(name, fn) { assert.equal(this[name], fn); delete this[name]; },
    postMessage(result, target) { replies.push({result, target}); }
  };
  targetWindow.top = child ? {} : targetWindow;
  const runtime = {sendMessage(message) {
    sent.push(message);
    return send ? send() : {ok: true, data: 42, internal: 'private'};
  }};
  const stop = installPortalBridge({origin, namespaces, maxPayloadBytes, targetWindow, runtime});
  const emit = (fields, event) => targetWindow.message({source: targetWindow, origin, data: {...request, ...fields}, ...event});
  return {sent, replies, emit, stop, targetWindow};
}

test('仅同源顶层指定命名空间可转发，按序列化后的 UTF-8 字节计量', async () => {
  assert.equal(setup({child: true}).targetWindow.message, undefined);
  assert.equal(setup({namespaces: []}).targetWindow.message, undefined);
  const fixture = setup({maxPayloadBytes: 5});
  const cyclic = {};
  cyclic.self = cyclic;
  await fixture.emit({}, {source: {}});
  await fixture.emit({}, {origin: origin + '.invalid'});
  for (const invalid of [
    {kind: 'ops-device-control-v1'}, {namespace: 'other'}, {namespace: 'BAD'}, {action: 1},
    {action: '  '}, {requestId: ''}, {requestId: 1}, {payload: '好a'}, {payload: cyclic}, {payload: 1n}
  ]) await fixture.emit(invalid);
  assert.deepEqual(fixture.sent, []);
  assert.deepEqual(fixture.replies, []);
  await fixture.emit({handle: 'discard'});
  assert.deepEqual(fixture.sent, [{kind: 'ops-collector-rpc-v1', namespace: 'demo', action: 'run', payload: '好'}]);
  assert.deepEqual(fixture.replies, [{target: origin, result: {
    kind: 'OPS_WORKSTATION_RPC_RESULT_V1', requestId: 'r1', namespace: 'demo', ok: true, data: 42
  }}]);
  fixture.stop();
  assert.equal(fixture.targetWindow.message, undefined);
});

test('超出默认上限、后台异常、卸载后的迟到响应', async () => {
  const failure = setup({send() { throw Error('private'); }});
  await failure.emit({payload: 'x'.repeat(262143)});
  assert.equal(failure.sent.length, 0);
  await failure.emit({payload: 'x'.repeat(262142)});
  assert.deepEqual(failure.replies[0].result, {
    kind: 'OPS_WORKSTATION_RPC_RESULT_V1', requestId: 'r1', namespace: 'demo',
    ok: false, error: 'MODULE_EXECUTION_FAILED'
  });
  const late = setup();
  const pending = late.emit();
  late.stop();
  await pending;
  assert.equal(late.replies.length, 0);
});

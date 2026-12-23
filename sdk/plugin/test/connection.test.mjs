import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { connection } from '../connection.mjs';
import { seal, unseal } from '../vault.mjs';

const origin = 'https://rscsiyu-sit.baozun.com';
const root = origin + '/api/core/v1/';
const resource = 'automation/resources/synthetic-resource';
const redeem = 'device-bindings/redeem', refresh = 'device-bindings/refresh';
const heart = resource + '/heartbeats', revoke = resource + '/device-revocation';
const binding = 'a'.repeat(32);
const secret = 'opsr.' + binding + '.' + 'A'.repeat(43);
const legacy = 'opsd.' + binding + '.' + 'B'.repeat(43);
const version = '1.1.0';
const fixture = { resource_id: 'synthetic-resource', resource_generation: 1 };
const error = { error: { code: 'DEVICE_BINDING_NOT_READY' } };

function setup(skew = 0) {
  let clock = Date.parse('2026-01-01T00:00:00Z'), disk, execute;
  const calls = [], alarms = [], tabs = [], replies = [];
  const stamp = (seconds = 0) => new Date(clock + seconds * 1000).toISOString();
  const store = {
    save: async item => { disk = structuredClone(await seal(item)); },
    load: async () => disk ? unseal(disk) : null,
    clear: async () => { disk = undefined; }
  };
  async function request(url, options) {
    calls.push({ url, ...options, body: options.body && JSON.parse(options.body) });
    const next = await replies.shift();
    if (!next || next instanceof Error) throw Error('synthetic transport failure ' + secret);
    return { url, headers: { get: key => key === 'X-Device-Time' ? stamp() : null }, status: next.status ?? 200, text: async () => JSON.stringify(next.value ?? next) };
  }
  function restart() {
    execute = connection({ version, store, schedule: enabled => alarms.push(enabled),
      openTab: async url => { tabs.push(url); }, now: () => clock + skew, request });
  }
  restart();
  const run = async (action, handle) => execute(action, handle ?? (await store.load())?.handle);
  const grant = (ttl = 900, id = binding) => ({ expires_at: stamp(ttl),
    device_bearer: ['opsd', id, String(clock / 1000 + ttl), 'C'.repeat(43)].join('.') });
  const enrolled = { ...fixture, origin, employee_id: 'synthetic-owner', expires_at: stamp(2592000), device_bearer: secret };
  const status = { ...fixture, resource_kind: 'EMPLOYEE_AGENT', runtime_version: version, state: 'REGISTERED',
    capabilities: ['device.heartbeat', 'device.status'], revision: 7, last_heartbeat_at: null };
  const pulse = { ...fixture, state: 'READY', received_at: stamp(), revision: 8 };
  const start = async () => {
    await run('connect');
    replies.push(enrolled, grant(), status, pulse);
    assert.equal((await run('tick')).state, 'connected');
  };
  return { calls, tabs, replies, alarms, run, store, restart, start, enrolled, status, pulse, grant, stamp,
    disk: () => disk, advance: seconds => { clock += seconds * 1000; } };
}

test('user approval uses one challenge across restart and wraps the proof in a non-extractable key', async () => {
  const x = setup();
  assert.equal((await x.run('tick')).state, 'empty');
  assert.equal(x.calls.length, 0);
  await x.run('connect');
  const pending = await x.store.load();
  const expected = createHash('sha256').update(pending.proof).digest('base64url');
  const url = new URL(x.tabs[0]);
  assert.equal(url.origin + url.pathname, origin + '/downloads');
  assert.deepEqual([...url.searchParams], [['device_challenge', expected], ['device_name', pending.name],
    ['scheduled_reviews', '1'], ['client', 'chrome']]);
  assert.equal(x.disk().key.extractable, false);
  await assert.rejects(crypto.subtle.exportKey('raw', x.disk().key));
  assert.equal(x.tabs[0].includes(pending.proof), false);
  x.replies.push({ status: 404, value: error }, Error(), x.enrolled, x.grant(), x.status, x.pulse);
  assert.equal((await x.run('tick')).state, 'approving');
  await x.run('connect');
  assert.equal(x.tabs[1], x.tabs[0]);
  assert.equal((await x.run('tick')).state, 'uncertain');
  x.restart();
  assert.equal((await x.run('cancel')).state, 'uncertain');
  const result = await x.run('tick');
  assert.equal(result.state, 'connected');
  assert.equal(result.deviceTail, undefined);
  assert.equal(JSON.stringify(result).includes(binding), false);
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(JSON.stringify(result).includes(pending.proof), false);
  assert.equal(JSON.stringify(result).includes(x.grant().device_bearer), false);
  assert.equal((await x.store.load()).proof, undefined);
  assert.equal(JSON.stringify(await x.store.load()).includes(x.grant().device_bearer), false);
  assert.deepEqual(x.calls.map(c => c.url), [redeem, redeem, redeem, refresh, resource, heart].map(path => root + path));
  for (const call of x.calls.slice(0, 3)) assert.deepEqual(call.body, {
    code_verifier: pending.proof, runtime_version: version, scheduled_reviews: true, client: 'chrome'
  });
  assert.deepEqual(x.calls[3].body, { refresh_token: secret });
  for (const [index, call] of x.calls.entries()) {
    assert.equal(call.redirect, 'error');
    assert.equal(call.credentials, 'omit');
    assert.equal(call.headers.Authorization, index < 4 ? undefined : 'Bearer ' + x.grant().device_bearer);
  }
  assert.equal(x.calls.at(-1).body.expected_revision, x.status.revision);
});

test('waking refreshes before expiry, restarting drops access, and offline never clears registration', async () => {
  const x = setup();
  await x.start();
  x.advance(500);
  x.replies.push(x.status, x.pulse);
  await x.run('tick');
  assert.equal(x.calls.length, 6);
  x.advance(380);
  x.replies.push(x.grant(), x.status, x.pulse);
  await x.run('tick');
  assert.equal(x.calls[6].url, root + refresh);
  x.restart();
  x.replies.push(Error());
  assert.equal((await x.run('tick')).state, 'offline');
  assert.equal((await x.store.load()).binding.device_bearer, secret);
  x.replies.push(x.grant(), x.status, x.pulse);
  await x.run('tick');
  assert.deepEqual(x.calls.slice(9).map(c => c.url), [refresh, refresh, resource, heart].map(path => root + path));
});

test('pause survives startup, resume checks first, stale popup cannot revoke, successful revoke clears the vault', async () => {
  const x = setup();
  await x.start();
  await x.run('pause');
  x.restart();
  assert.equal((await x.run('tick')).state, 'paused');
  assert.equal(x.calls.length, 4);
  assert.equal(x.alarms.at(-1), false);
  x.replies.push(x.grant(), x.status, x.pulse);
  assert.equal((await x.run('resume')).state, 'connected');
  assert.equal(x.alarms.at(-1), true);
  await x.run('revoke', 'another-device');
  assert.equal(x.calls.length, 7);
  x.replies.push({ revoked: true });
  assert.equal((await x.run('revoke')).state, 'revoked');
  assert.equal(x.calls.at(-1).url, root + revoke);
  assert.equal(x.calls.at(-1).headers.Authorization, 'Bearer ' + x.grant().device_bearer);
  assert.deepEqual(x.calls.at(-1).body, { resource_generation: 1 });
  assert.equal(x.alarms.at(-1), false);
  assert.equal(await x.store.load(), null);
});

test('server deadlines tolerate clock skew without extending a credential', async () => {
  for (const skew of [-120000, 120000]) {
    const x = setup(skew);
    await x.start();
    x.restart();
    x.replies.push(x.grant(), x.status, x.pulse);
    assert.equal((await x.run('tick')).state, 'connected');
  }
});

test('abandoning an unconfirmed approval destroys its proof and never reuses it', async () => {
  const x = setup();
  await x.run('connect');
  const first = (await x.store.load()).proof;
  assert.equal((await x.run('cancel')).state, 'empty');
  assert.equal(x.disk(), undefined);
  await x.run('connect');
  assert.notEqual((await x.store.load()).proof, first);
});

test('lost revoke is never repeated by timer or restart, explicit check only reads original resource', async () => {
  const x = setup();
  await x.start();
  x.replies.push(Error());
  assert.equal((await x.run('revoke')).state, 'revoking');
  x.restart();
  await x.run('tick');
  await x.run('revoke');
  assert.equal(x.calls.length, 5);
  x.replies.push({ revoked: false });
  assert.equal((await x.run('check')).state, 'paused');
  assert.equal(x.calls.at(-1).url, root + 'device-bindings/revocation-status');
  assert.equal(x.calls.filter(c => c.url === root + revoke).length, 1);
});

test('revoke committed without reply survives restart; an arbitrary denial is not proof', async () => {
  const x = setup();
  await x.start();
  x.replies.push(Error());
  await x.run('revoke');
  x.restart();
  x.replies.push({ status: 401 }, { revoked: true });
  assert.equal((await x.run('check')).state, 'revoking');
  assert.equal((await x.run('check')).state, 'revoked');
  assert.equal(x.disk(), undefined);
  assert.equal(x.calls.filter(c => c.url === root + revoke).length, 1);
});

test('a denied registration or revoked resource stops all subsequent background traffic', async () => {
  for (const rejection of [[{ status: 403 }], [{ status: 401 }], ['revoked']]) {
    const x = setup();
    await x.start();
    x.restart();
    x.replies.push(...(rejection[0] === 'revoked' ? [x.grant(), { ...x.status, state: 'REVOKED' }] : rejection));
    assert.equal((await x.run('tick')).state, 'denied');
    assert.equal(x.alarms.at(-1), false);
    const total = x.calls.length;
    x.restart();
    await x.run('tick');
    assert.equal(x.calls.length, total);
  }
});

test('short credential has strict scope, schema and deadline, legacy registration uses no refresh', async () => {
  const x = setup();
  await x.run('connect');
  x.replies.push(x.enrolled);
  for (const grant of [x.grant(901), x.grant(0), x.grant(900, 'f'.repeat(32)), { ...x.grant(), extra: true },
    { ...x.grant(), expires_at: x.stamp(60) }, { ...x.grant(), device_bearer: secret }]) {
    x.replies.push(grant);
    assert.equal((await x.run('tick')).state, 'offline');
    assert.equal(x.calls.at(-1).url, root + refresh);
  }
  const y = setup();
  await y.run('connect');
  y.replies.push({ ...y.enrolled, device_bearer: legacy, expires_at: y.stamp(300) }, y.status, y.pulse);
  const view = await y.run('tick');
  assert.equal(view.state, 'connected');
  assert.equal(view.deviceTail, undefined);
  assert.equal(y.calls[1].headers.Authorization, 'Bearer ' + legacy);
  y.advance(301);
  assert.equal((await y.run('tick')).state, 'denied');
  assert.equal(y.calls.length, 3);
});

test('an uncertain or unauthorized heartbeat must be preceded by another read before any new write', async () => {
  const x = setup();
  await x.start();
  x.replies.push(x.status, { status: 401 });
  assert.equal((await x.run('tick')).state, 'offline');
  assert.equal(x.calls.length, 6);
  x.replies.push(x.grant(), { ...x.status, revision: 10 }, { ...x.pulse, revision: 11 });
  assert.equal((await x.run('tick')).state, 'connected');
  assert.equal(x.calls[6].url, root + refresh);
  assert.equal(x.calls[7].method, 'GET');
  assert.equal(x.calls[8].body.expected_revision, 10);
  assert.notEqual(x.calls[8].body.event_id, x.calls[5].body.event_id);
});

test('换人时清除旧员工的连接时间与设备信息，原弹窗操作不能影响新登记', async () => {
  const x = setup();
  await x.start();
  const old = await x.run('view');
  assert.ok(old.heartbeat);
  x.replies.push({ revoked: true });
  const removed = await x.run('revoke');
  for (const key of ['name', 'handle', 'heartbeat', 'expires']) assert.equal(removed[key], undefined);
  const next = await x.run('connect');
  assert.notEqual(next.handle, old.handle);
  assert.equal(next.heartbeat, undefined);
  const other = 'd'.repeat(32);
  const replacement = { ...x.enrolled, employee_id: 'second-owner', device_bearer: secret.replace(binding, other) };
  x.replies.push(replacement, x.grant(600, other), x.status, x.pulse);
  assert.equal((await x.run('tick')).state, 'connected');
  assert.equal(x.calls.at(-1).headers.Authorization, 'Bearer ' + x.grant(600, other).device_bearer);
  const before = x.calls.length;
  for (const action of ['pause', 'clear', 'revoke', 'cancel']) await x.run(action, old.handle);
  assert.equal(x.calls.length, before);
  assert.equal((await x.store.load()).binding.employee_id, 'second-owner');
});

test('解除已确认但本机清除失败时，重启只清本机，不再上报心跳或重复撤销', async () => {
  const x = setup();
  await x.start();
  const clear = x.store.clear;
  x.store.clear = async () => { throw Error('synthetic local storage fault'); };
  x.replies.push({ revoked: true });
  const view = await x.run('revoke');
  assert.equal(view.mode, 'clearing');
  assert.equal(view.state, 'clearing');
  assert.deepEqual(await x.store.load(), { schema: 1, mode: 'clearing', handle: view.handle });
  x.restart();
  const total = x.calls.length;
  await x.run('tick');
  await x.run('connect');
  assert.equal((await x.run('view')).state, 'clearing');
  x.store.clear = clear;
  assert.equal((await x.run('clear')).state, 'revoked');
  assert.equal(await x.store.load(), null);
  assert.equal(x.calls.length, total);
});

test('超时待核实期间到期仍按原登记查询撤销状态，不换人、不重发解除请求', async () => {
  const x = setup();
  await x.start();
  x.replies.push(Error());
  assert.equal((await x.run('revoke')).state, 'revoking');
  x.advance(2592001);
  x.restart();
  for (const action of ['clear', 'connect', 'tick']) assert.equal((await x.run(action)).state, 'revoking');
  x.replies.push({ revoked: true });
  assert.equal((await x.run('check')).state, 'revoked');
  assert.deepEqual(x.calls.at(-1).body, { registration_token: secret });
  assert.equal(x.calls.at(-1).headers.Authorization, undefined);
  assert.equal(x.calls.filter(c => c.url === root + revoke).length, 1);
});

test('授权失效只允许显式清除本机，不能把本机清除说成服务端解除', async () => {
  const x = setup();
  await x.start();
  x.advance(2592001);
  assert.equal((await x.run('tick')).state, 'denied');
  const before = x.calls.length;
  assert.equal((await x.run('connect')).state, 'denied');
  assert.equal((await x.run('clear')).state, 'cleared');
  assert.equal(x.calls.length, before);
  assert.equal(await x.store.load(), null);
});

test('missed alarms cannot keep a stale heartbeat connected', async () => {
  const x = setup();
  await x.start();
  x.advance(59);
  assert.equal((await x.run('view')).state, 'connected');
  x.advance(1);
  assert.equal((await x.run('view')).state, 'active');
});

test('升级时保留尚待确认的原申请，读回错版登记后停止，不领取新任务',async()=>{
  const f=setup();
  await f.run('connect');
  const pending=await f.store.load();
  await f.store.save({...pending,version:'1.0.0',redeemPending:true});
  f.restart();
  f.replies.push(f.enrolled);
  assert.equal((await f.run('tick')).state,'upgrade');
  assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].body.code_verifier,pending.proof);
  assert.equal(f.calls[0].body.runtime_version,'1.0.0');
  assert.equal((await f.store.load()).version,'1.0.0');
  assert.equal(f.alarms.at(-1),false);
});

test('版本变更后保留原登记，仅允许核实解除', async () => {
  const x = setup();
  await x.start();
  const prior = {...await x.store.load(), version: '1.0.0'};
  await x.store.save(prior);
  x.restart();
  for (const action of ['view', 'tick', 'check', 'resume', 'connect']) {
    assert.equal((await x.run(action)).state, 'upgrade');
  }
  assert.deepEqual(await x.store.load(), prior);
  assert.equal(x.calls.length, 4);
  x.replies.push(x.grant(), {revoked: true});
  assert.equal((await x.run('revoke')).state, 'revoked');
});

test('旧任务记录原样保留，拒绝接管、清除和替换', async () => {
  const x = setup();
  await x.start();
  const prior = {...await x.store.load(), job: {phase: 'reading', task_id: 'historical'}};
  await x.store.save(prior);
  x.restart();
  for (const action of ['view', 'connect', 'check', 'tick', 'resume', 'revoke', 'clear']) {
    assert.deepEqual(await x.run(action), {state: 'unavailable', mode: 'unknown'});
  }
  assert.deepEqual(await x.store.load(), prior);
  assert.equal(x.calls.length, 4);
  assert.equal(x.alarms.at(-1), false);
});

test('含点的员工编号可登记并识别换人，资源编号和本机标识不能沿用员工格式', async () => {
  const x = setup();
  x.enrolled.employee_id = 'account.one';
  await x.run('owner', x.enrolled.employee_id);
  await x.start();
  assert.equal((await x.run('owner', 'account.two')).state, 'switched');
  for (const value of ['.leading', '_leading', '-leading', 'a'.repeat(129)]) {
    await assert.rejects(x.run('owner', value));
  }
  const record = await x.store.load();
  for (const invalid of [{handle: 'local.handle'}, {binding: {...record.binding, resource_id: 'bad.resource'}}]) {
    await x.store.save({...record, ...invalid});
    assert.equal((await x.run('view')).state, 'unavailable');
  }
  assert.equal(x.calls.length, 4);
});

test('先打开登记页再登录时，首位已核实的使用人也受换人保护', async () => {
  const x = setup();
  const application = await x.run('connect');
  await x.run('owner', 'initial');
  assert.equal((await x.run('owner', 'next')).state, 'switched');
  assert.equal((await x.run('cancel', application.handle)).state, 'switched');
  assert.equal((await x.run('tick')).state, 'switched');
  assert.equal(x.calls.length, 0);
  assert.equal((await x.store.load()).approver, 'initial');
});

for (const action of ['connect', 'check']) {
  test(`待确认时换人，只有本人用新标识执行 ${action} 才继续原申请，关页后心跳保持`, async () => {
    const x = setup();
    await x.run('owner', x.enrolled.employee_id);
    const original = await x.run('connect');
    const proof = (await x.store.load()).proof;
    await x.run('owner', 'other');
    const fresh = (await x.store.load()).handle;
    assert.notEqual(fresh, original.handle);
    assert.equal((await x.run(action, fresh)).state, 'switched');
    x.restart();
    assert.equal((await x.run(action, fresh)).state, 'switched');
    await x.run('owner', x.enrolled.employee_id);
    await x.run('view');
    await x.run(action, original.handle);
    await x.run('tick');
    assert.equal(x.calls.length, 0);
    assert.equal(x.tabs.length, 1);
    assert.equal(x.alarms.at(-1), false);

    x.replies.push(x.enrolled, x.grant(), x.status, x.pulse);
    if (action === 'connect') {
      assert.equal((await x.run('connect', fresh)).state, 'approving');
      assert.deepEqual(x.tabs, [x.tabs[0], x.tabs[0]]);
      assert.equal((await x.run('tick')).state, 'connected');
    } else {
      assert.equal((await x.run('check', fresh)).state, 'connected');
    }
    assert.equal(x.alarms.at(-1), true);
    assert.equal(x.calls[0].body.code_verifier, proof);
    x.advance(30);
    x.replies.push({...x.status, revision: 8}, {...x.pulse, revision: 9, received_at: x.stamp()});
    assert.equal((await x.run('tick')).heartbeat, x.stamp());
    assert.deepEqual(x.calls.map(call => call.url), [redeem, refresh, resource, heart, resource, heart].map(path => root + path));
  });
}

test('换人前的兑换回执不明时只准本人核对，恢复后重新启用心跳定时器', async () => {
  const x = setup();
  await x.run('owner', x.enrolled.employee_id);
  await x.run('connect');
  x.replies.push(Error());
  assert.equal((await x.run('tick')).state, 'uncertain');
  await x.run('owner', 'other.user');
  await x.run('owner', x.enrolled.employee_id);
  assert.equal((await x.run('connect')).state, 'uncertain');
  await x.run('tick');
  assert.equal(x.calls.length, 1);
  assert.equal(x.tabs.length, 1);
  assert.equal(x.alarms.at(-1), false);
  x.replies.push({then(resolve) {
    // Simulate the alarm disappearing while the original approval is being read back.
    x.alarms.push(false);
    resolve(x.enrolled);
  }}, x.grant(), x.status, x.pulse);
  assert.equal((await x.run('check')).state, 'connected');
  assert.deepEqual(x.calls[1].body, x.calls[0].body);
  assert.equal(x.alarms.at(-1), true);
});

test('换人期间拒绝迟到的资源响应，重启仍隐藏原登记，原用户回来需显式恢复', async () => {
  const x = setup();
  await x.run('owner', x.enrolled.employee_id);
  await x.start();
  const previous = await x.run('view');
  let release;
  x.replies.push(new Promise(resolve => { release = resolve; }));
  const working = x.run('tick');
  while (x.calls.length < 5) await new Promise(resolve => setImmediate(resolve));
  const incoming = x.run('owner', 'other');
  release(x.status);
  const hidden = {state: 'switched', mode: 'switched'};
  assert.deepEqual(await working, hidden);
  assert.deepEqual(await incoming, hidden);
  assert.deepEqual(await x.run('check'), hidden);
  assert.equal(x.calls.at(-1).method, 'GET');
  x.restart();
  assert.deepEqual(await x.run('view'), hidden);
  await x.run('owner', x.enrolled.employee_id);
  assert.equal((await x.run('tick')).state, 'paused');
  assert.equal((await x.run('resume', previous.handle)).state, 'paused');
  assert.equal(x.calls.length, 5);
  x.replies.push(x.grant(), x.status, x.pulse);
  assert.equal((await x.run('resume')).state, 'connected');
});

test('资源归属、能力、版本或代次异常时不发心跳', async () => {
  const x = setup();
  await x.start();
  for (const change of [
    {resource_id: 'other'}, {resource_generation: 2}, {runtime_version: '0.0.1'},
    {capabilities: ['device.status', 'other']}, {revision: 0}
  ]) {
    x.replies.push({...x.status, ...change});
    assert.equal((await x.run('tick')).state, 'offline');
    assert.equal(x.calls.at(-1).method, 'GET');
  }
});

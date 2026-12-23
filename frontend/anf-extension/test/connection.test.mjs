import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { connection } from '../extension/connection.mjs';
import { couponStep } from '../extension/coupon-task.mjs';
import { seal, unseal } from '../extension/vault.mjs';
import manifest from '../extension/manifest.json' with {type:'json'};

const origin = 'https://rscsiyu-sit.baozun.com';
const root = origin + '/api/core/v1/';
const resource = 'automation/resources/synthetic-resource';
const redeem = 'device-bindings/redeem', refresh = 'device-bindings/refresh';
const heart = resource + '/heartbeats', revoke = resource + '/device-revocation';
const binding = 'a'.repeat(32);
const secret = 'opsr.' + binding + '.' + 'A'.repeat(43);
const legacy = 'opsd.' + binding + '.' + 'B'.repeat(43);
const version = manifest.version;
const fixture = { resource_id: 'synthetic-resource', resource_generation: 1 };
const error = { error: { code: 'DEVICE_BINDING_NOT_READY' } };

function setup(skew = 0, gate, coupon, forgetSites, enableBape=false, clearance, clearanceSource) {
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
    execute = connection({ version, gate, coupon, clearance, clearanceSource, enableBape, forgetSites, store, schedule: enabled => alarms.push(enabled),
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

test('P3 session uses only the registered owner device and fixed Core route',async()=>{
  const brand='e4df136a99874a164cf5910e8f8921c9', trigger={brand_id:brand,execution_id:'execution',task_id:'task',allow_claim:true};
  let invoked=0;
  const step=async ({identity,request,trigger:actual})=>{
    invoked++;
    assert.deepEqual(identity,{employee_id:'synthetic-owner',resource_id:'synthetic-resource',resource_generation:1});
    assert.deepEqual(actual,trigger);
    assert.deepEqual(await request('execution','claim',{idempotency_key:'original'}),{assignment:'fixture'});
    await assert.rejects(request('other','claim',{idempotency_key:'other'}));
    return {state:'completed',device_bearer:'must-not-leak'};
  };
  const f=setup(0,undefined,undefined,undefined,false,step);
  await f.start();
  assert.deepEqual(await f.run('clearance',trigger),{state:'unavailable'});
  assert.equal(invoked,0);
  await f.run('owner','synthetic-owner');
  f.replies.push({assignment:'fixture'});
  assert.deepEqual(await f.run('clearance',trigger),{state:'completed'});
  const sent=f.calls.at(-1);
  assert.equal(sent.url,root+resource+'/clearance-session');
  assert.deepEqual(sent.body,{execution_id:'execution',action:'claim',body:{idempotency_key:'original'}});
  assert.equal(sent.credentials,'omit');
  assert.match(sent.headers.Authorization,/^Bearer opsd\./);
  assert.deepEqual(await f.run('clearance',{...trigger,brand_id:'other'}),{state:'unavailable'});
  assert.equal(invoked,1);
});

test('P3 in-flight work aborts immediately on employee change and cannot send a late Core request',async()=>{
  const started=Promise.withResolvers();let callAfterAbort;
  const step=async ({signal,request})=>{
    started.resolve();
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    try {await request('execution','renew',{});} catch {callAfterAbort=true;}
    return {state:'unknown'};
  };
  const f=setup(0,undefined,undefined,undefined,false,step);
  await f.start();await f.run('owner','synthetic-owner');
  const original=f.calls.length;
  const pending=f.run('clearance',{brand_id:'e4df136a99874a164cf5910e8f8921c9',task_id:'task',execution_id:'execution',allow_claim:true});
  await started.promise;
  const change=f.run('owner','different-person');
  assert.deepEqual(await pending,{state:'unknown'});
  assert.equal((await change).state,'switched');
  assert.equal(callAfterAbort,true);assert.equal(f.calls.length,original);
});

test('P3 recovery mode permits only the original read even if a caller attempts claim or report',async()=>{
  const step=async ({request})=>{
    await assert.rejects(request('execution','claim',{idempotency_key:'replay'}));
    await assert.rejects(request('execution','report',{status:'RUNNING'}));
    assert.deepEqual(await request('execution','read',{event_id:'original-event'}),{receipt:'fixture'});
    return {state:'recovered'};
  };
  const f=setup(0,undefined,undefined,undefined,false,step);
  await f.start();await f.run('owner','synthetic-owner');
  const before=f.calls.length;f.replies.push({receipt:'fixture'});
  assert.deepEqual(await f.run('clearance',{brand_id:'e4df136a99874a164cf5910e8f8921c9',
    task_id:'task',execution_id:'execution',allow_claim:false}),{state:'recovered'});
  assert.equal(f.calls.length,before+1);
  assert.deepEqual(f.calls.at(-1).body,{execution_id:'execution',action:'read',body:{event_id:'original-event'}});
});

test('P3 source collection is bound to a fixed endpoint and its own action allowlist',async()=>{
  const source=async ({request})=>{
    await assert.rejects(request('delete'));
    assert.deepEqual(await request('check'),{state:'RUNNING'});
    return {state:'completed'};
  };
  const f=setup(0,undefined,undefined,undefined,false,undefined,source);
  await f.start();await f.run('owner','synthetic-owner');f.replies.push({state:'RUNNING'});
  const brand='e4df136a99874a164cf5910e8f8921c9';
  assert.deepEqual(await f.run('clearance-source',{brand_id:brand,collection_id:'collection'}),{state:'completed'});
  assert.equal(f.calls.at(-1).url,root+resource+'/clearance-source-collection');
  assert.deepEqual(f.calls.at(-1).body,{brand_id:brand,collection_id:'collection',action:'check'});
});

test('device connection only requires the two original origins, alarms and packaged code', async () => {
  const load = file => readFile(new URL('../extension/' + file, import.meta.url), 'utf8');
  const manifest = JSON.parse(await load('manifest.json'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.minimum_chrome_version, '120');
  assert.deepEqual(manifest.host_permissions, [origin + '/*', 'https://pioneer.baozun.com/*']);
  assert.deepEqual(manifest.permissions, ['alarms']);
  for (const key of ['externally_connectable', 'web_accessible_resources'])
    assert.equal(manifest[key], undefined);
  for (const file of ['worker.mjs', 'popup.js', 'vault.mjs', 'connection.mjs'])
    assert.doesNotMatch(await load(file), /nativeMessaging|sendNativeMessage|document\.cookie|eval\(/);
  const source=await load('connection.mjs');
  assert.equal(source.match(/review-starts/g)?.length,1);
  assert.match(source,/review-starts',\{enabled:false\},token/);
});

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
  assert.equal(result.deviceTail, binding.slice(-6));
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
  assert.equal(view.deviceTail,binding.slice(-6));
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
  assert.deepEqual(await x.store.load(), { mode: 'clearing', handle: view.handle });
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

test('Pioneer 核对过程中禁止换人，待原页面结束后才允许解除登记', async () => {
  const gate = { readers: new Set(), changing: false };
  const x = setup(0, gate);
  await x.start();
  gate.readers.add('active scan');
  const before = x.calls.length;
  assert.equal((await x.run('revoke')).state, 'reading');
  assert.equal(x.calls.length, before);
  assert.equal((await x.store.load()).mode, 'active');
  gate.readers.clear();
  x.replies.push({ revoked: true });
  assert.equal((await x.run('revoke')).state, 'revoked');
  assert.equal(gate.changing, false);
});

test('员工更换时新授权失败不带出上次连接的时间和计数', async () => {
  const x = setup();
  await x.start();
  x.replies.push(Error(), { revoked: true });
  assert.equal((await x.run('tick')).state, 'offline');
  await x.run('revoke');
  await x.run('connect');
  x.replies.push({ status: 404, value: error });
  const next = await x.run('tick');
  assert.equal(next.state, 'approving');
  assert.equal(next.heartbeat, undefined);
  assert.equal(next.expires, undefined);
});

test('missed alarms cannot keep a stale heartbeat connected', async () => {
  const x = setup();
  await x.start();
  x.advance(59);
  assert.equal((await x.run('view')).state, 'connected');
  x.advance(1);
  assert.equal((await x.run('view')).state, 'active');
});

test('已关采集页的原单在活动核对期间继续续约，暂停后不再接单',async()=>{
  const gate={readers:new Set(),changing:false};
  let steps=0;
  const f=setup(0,gate,async({job,persist,binding})=>{
    assert.equal(binding.employee_id,'synthetic-owner');
    if(!steps++)return persist({task_id:'synthetic',closed:true,phase:'review'});
    assert.equal(job.task_id,'synthetic');
    assert.equal(gate.changing,false);
  });
  await f.start();
  f.restart();
  gate.readers.add('preview');
  f.replies.push(f.grant(),f.status,f.pulse);
  assert.equal((await f.run('tick')).coupon,'review');
  assert.equal(steps,2);
  f.replies.push(f.grant(),{available:false});
  assert.equal((await f.run('pause')).state,'paused');
  assert.deepEqual(f.calls.at(-1).body,{enabled:false});
  await f.run('tick');
  assert.equal(steps,2);
});

test('采集中仍可打开弹窗并立即暂停，重新打开不重跑采集', {timeout:2000},async()=>{
  let ready;
  const started=new Promise(resolve=>{ready=resolve;});
  const f=setup(0,undefined,async({persist,signal})=>{
    await persist({phase:'reading',task_id:'synthetic'});
    ready();
    await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('stopped'))));
  });
  await f.run('connect');
  f.replies.push(f.enrolled,f.grant(),f.status,f.pulse,f.grant(),{available:false});
  const tick=f.run('tick');
  await started;
  const view=await f.run('view');
  assert.equal(view.coupon,'reading');
  const stopping=f.run('pause',view.handle);
  assert.equal((await tick).state,'taskUnconfirmed');
  assert.equal((await stopping).state,'paused');
  assert.equal((await f.store.load()).job.phase,'uncertain');
});
test('解除后网站授权未清除时不可更换登记',async()=>{
  let blocked=true;
  const f=setup(0,undefined,undefined,async()=>{if(blocked)throw Error();});
  await f.start();
  f.replies.push({revoked:true});
  assert.equal((await f.run('revoke')).state,'clearing');
  assert.equal((await f.run('connect')).state,'clearing');
  blocked=false;
  assert.equal((await f.run('clear')).state,'revoked');
});

test('设备心跳未返回时查看并暂停，后续不进入领取', {timeout:2000},async()=>{
  let count=0, release;
  const f=setup(0,undefined,async()=>{count++;});
  await f.start();
  const wait=new Promise(resolve=>{release=resolve;});
  f.replies.push(f.status,wait);
  const tick=f.run('tick');
  while(f.replies.length)await new Promise(resolve=>setTimeout(resolve,1));
  const view=await f.run('view');
  assert.equal(view.mode,'active');
  const pause=f.run('pause',view.handle);
  release(f.pulse);
  await tick;
  assert.equal((await pause).state,'paused');
  assert.equal(count,1);
});

test('停收未确认跨重启保留，核实前不继续接单',async()=>{
  const f=setup(0,undefined,async({persist})=>persist(null));
  await f.start();
  f.replies.push(f.grant(),Error('lost'));
  assert.equal((await f.run('pause')).state,'pauseUnconfirmed');
  f.restart();
  for(const action of ['view','tick','resume'])assert.equal((await f.run(action)).state,'pauseUnconfirmed');
  f.replies.push(f.grant(),{available:false});
  assert.equal((await f.run('pause')).state,'paused');
  assert.equal((await f.store.load()).binding.employee_id,'synthetic-owner');
});

test('升级后不冒充旧版心跳或接单，保留原登记并可核实解除',async()=>{
  const f=setup(0,undefined,async()=>{});
  await f.start();
  const record=await f.store.load();
  await f.store.save({...record,version:'1.0.0',job:{phase:'reading',task_id:'task-12345678'}});
  f.restart();
  const count=f.calls.length;
  for(const action of ['view','tick','check','resume','connect']){
    const view=await f.run(action);
    assert.equal(view.state,'upgrade');
    assert.equal(view.mode,'upgrade');
    assert.equal(view.coupon,undefined);
    assert.equal(view.taskTail,'12345678');
  }
  assert.equal(f.alarms.at(-1),false);
  assert.equal(f.calls.length,count);
  assert.equal((await f.store.load()).job.phase,'reading');
  f.replies.push(f.grant(),Error('unknown'));
  assert.equal((await f.run('revoke')).state,'revoking');
  f.replies.push({revoked:true});
  assert.equal((await f.run('check')).state,'revoked');
  assert.equal(await f.store.load(),null);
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

function testCoupon(params){
  const browser={permissions:{contains:async()=>true}};
  return couponStep({...params,browser});
}

test('仅在空闲接单明确被中台拒绝时停收 Rapido，重启后心跳和其他业务仍可运行',async t=>{
  let count=0;
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    assert.equal(url,root+resource+'/review-starts');
    assert.equal(JSON.parse(opts.body).chrome_rapido_coupon,true);
    count++;
    return count===1
      ? {url,status:403,ok:false,json:async()=>({error:{code:'PERMISSION_DENIED'}})}
      : {url,status:200,ok:true,text:async()=>JSON.stringify({available:false})};
  });
  const gate={readers:new Set(),changing:false};
  const f=setup(0,gate,testCoupon);
  await f.run('connect');
  f.replies.push(f.enrolled,f.grant(),f.status,f.pulse);
  const result=await f.run('tick');
  assert.equal(result.state,'connected');
  assert.equal(result.coupon,'rapidoDenied');
  assert.equal((await f.store.load()).job,undefined);
  assert.equal(gate.changing,false);
  f.restart();
  f.replies.push(f.grant(),f.status,f.pulse,f.status,f.pulse);
  assert.equal((await f.run('tick')).coupon,'rapidoDenied');
  assert.equal((await f.run('view')).coupon,'rapidoDenied');
  assert.equal((await f.run('tick')).state,'connected');
  assert.equal(f.alarms.at(-1),true);
  assert.equal(count,1);
  f.replies.push(f.status,f.pulse);
  assert.equal((await f.run('check')).coupon,undefined);
  assert.equal(count,2);
  f.replies.push(f.status,f.pulse);
  await f.run('tick');
  assert.equal(count,3);
  assert.equal(f.tabs.length,1);
});

test('没有明确拒绝证据或已有未知回执，不丢弃接单凭据、原单或领取请求',async t=>{
  let code;
  t.mock.method(globalThis,'fetch',async url=>({url,status:403,ok:false,json:async()=>({error:{code}})}));
  const f=setup(0,undefined,testCoupon);
  code='OTHER_ERROR';
  await f.run('connect');
  f.replies.push(f.enrolled,f.grant(),f.status,f.pulse);
  assert.equal((await f.run('tick')).state,'pollUnconfirmed');
  const previous=await f.store.load();
  assert.equal(previous.job.phase,'poll');
  code='PERMISSION_DENIED';
  for(const phase of ['poll','redeem','claim']){
    const job={...previous.job,phase,...(phase==='poll'?{}:{task_id:'original',execution_id:'same'}),
      ...(phase==='claim'?{claim:{idempotency_key:'original-key'}}:{})};
    await f.store.save({...previous,job});
    f.replies.push(f.status,f.pulse);
    assert.equal((await f.run('tick')).state,phase==='poll'?'pollUnconfirmed':'taskUnconfirmed');
    const record=await f.store.load();
    assert.deepEqual(record.job,job);
    assert.equal(record.rapidoDenied,false);
  }
});

test('核实 Rapido 权限时如遇新任务，只保存原申请，不在状态检查内领取',async t=>{
  let count=0;
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url,root+resource+'/review-starts');
    if(!count++)return {url,status:403,ok:false,json:async()=>({error:{code:'BRAND_NOT_ENABLED'}})};
    return {url,status:200,ok:true,text:async()=>JSON.stringify({available:true,
      brand_id:'842552234f8c9496f6c55ba2359ae221',application_id:'p4-rapido-review',task_id:'original',execution_id:'run'})};
  });
  const f=setup(0,undefined,testCoupon);
  await f.run('connect');
  f.replies.push(f.enrolled,f.grant(),f.status,f.pulse,f.status,f.pulse);
  assert.equal((await f.run('tick')).coupon,'rapidoDenied');
  assert.equal((await f.run('check')).coupon,'redeem');
  const {job}=await f.store.load();
  assert.equal(job.task_id,'original');
  assert.equal(count,2);
});

test('中台使用人变更立刻停收，保留未知领取记录且原使用人回到工作台也不自动恢复',async()=>{
  let steps=0;
  const job={phase:'claim',task_id:'old-task-12345678',claim:{idempotency_key:'original'}};
  const f=setup(0,undefined,async({persist})=>{steps++;await persist(job);});
  await f.run('owner','synthetic-owner');
  await f.start();
  const previous=await f.store.load();
  const calls=f.calls.length;
  await f.run('owner','synthetic-owner');
  assert.equal((await f.run('view')).taskTail,'12345678');
  assert.deepEqual(await f.run('owner','second'),{state:'switched',mode:'switched'});
  assert.equal(f.alarms.at(-1),false);
  const frozen=await f.store.load();
  assert.notEqual(frozen.handle,previous.handle);
  assert.equal(frozen.mode,'pauseUnconfirmed');
  assert.equal(frozen.switched,true);
  assert.deepEqual(frozen.job,job);
  for(const action of ['view','tick','pause','resume','clear','check','connect','revoke']){
    assert.deepEqual(await f.run(action,frozen.handle),{state:'switched',mode:'switched'});
  }
  f.restart();
  assert.deepEqual(await f.run('tick'),{state:'switched',mode:'switched'});
  assert.deepEqual(await f.run('view'),{state:'switched',mode:'switched'});
  await f.run('owner','synthetic-owner');
  for(const action of ['tick','view','resume'])assert.equal((await f.run(action)).state,'pauseUnconfirmed');
  assert.deepEqual((await f.store.load()).job,job);
  assert.equal(f.calls.length,calls);
  assert.equal(steps,1);
  assert.equal(f.alarms.at(-1),false);
  f.replies.push(f.grant(),{available:false});
  assert.equal((await f.run('pause')).state,'paused');
  assert.deepEqual((await f.store.load()).job,job);
  assert.equal((await f.run('resume',previous.handle)).state,'paused');
});

test('更换员工时中止已开始的采集，迟到的状态和结果不会显示给后来的员工',{timeout:2500},async()=>{
  const started=Promise.withResolvers();
  const f=setup(0,undefined,async({persist,signal})=>{
    await persist({phase:'reading',task_id:'customer-order'});
    started.resolve();
    await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('interrupted'))));
  });
  await f.run('connect');
  f.replies.push(f.enrolled,f.grant(),f.status,f.pulse);
  const tick=f.run('tick');
  await started.promise;
  const owner=f.run('owner','second');
  assert.deepEqual(await tick,{state:'switched',mode:'switched'});
  assert.deepEqual(await owner,{state:'switched',mode:'switched'});
  assert.deepEqual((await f.store.load()).job,{phase:'uncertain',task_id:'customer-order'});
  assert.equal(f.alarms.at(-1),false);
});

test('换人发生在设备心跳或登记确认期间，不得进入原接单流程',async()=>{
  for(const pending of ['registration','pulse']){
    let calls=0;
    const f=setup(0,undefined,async()=>{calls++;});
    const hold=Promise.withResolvers();
    await f.run('connect');
    if(pending==='registration')f.replies.push(hold.promise);
    else f.replies.push(f.enrolled,f.grant(),f.status,hold.promise);
    const tick=f.run('tick');
    while(f.replies.length)await new Promise(resolve=>setTimeout(resolve,1));
    const owner=f.run('owner','second');
    hold.resolve(pending==='registration'?f.enrolled:f.pulse);
    assert.deepEqual(await tick,{state:'switched',mode:'switched'});
    await owner;
    const frozen=await f.store.load();
    assert.equal(frozen.binding.employee_id,'synthetic-owner');
    assert.equal(frozen.mode,'paused');
    assert.equal(f.alarms.at(-1),false);
    assert.equal(calls,0);
  }
});

test('没有确认到新的员工时，网页自然过期不替用户撤销已获准的定时连接',async()=>{
  let calls=0;
  const f=setup(0,undefined,async()=>{calls++;});
  await f.run('owner','synthetic-owner');
  await f.start();
  f.restart();
  f.replies.push(f.grant(),f.status,f.pulse);
  assert.equal((await f.run('tick')).state,'connected');
  assert.equal(calls,2);
  assert.equal(f.alarms.at(-1),true);
});

test('已有 AF 活动占用浏览器时，Rapido 登录等待只获准核实回执和续租',async()=>{
  const gate={readers:new Set(),changing:false};
  const decisions=[];
  const f=setup(0,gate,async({persist,job,deferRead})=>{
    if(!job)return persist({phase:'login',task_id:'original'});
    decisions.push(deferRead);
  });
  await f.start();
  gate.readers.add('AF');
  f.replies.push(f.status,f.pulse,f.status,f.pulse);
  await f.run('tick');
  assert.deepEqual(decisions,[true]);
  gate.readers.delete('AF');
  await f.run('tick');
  assert.deepEqual(decisions,[true,false]);
});

const dual=(step,gate)=>setup(0,gate,step,undefined,true);
const assigned=(brand,phase)=>({task_id:brand+'-original',execution_id:brand+'-execution',
  assignment:{lease_id:brand+'-lease'},phase,...(brand==='bape'?{bape:true}:{})});

test('双品牌各自保留未知轮询的原凭据，同时上报全部就绪能力',async()=>{
  const requests=[];
  const f=dual(params=>couponStep({...params,enableBape:true,browser:{permissions:{contains:async()=>true}},
    request:async(path,body)=>{
      requests.push({path,...body});
      if(requests.length<=2)throw Error('offline');
      return {available:false};
    }}));
  await f.run('connect');
  f.replies.push(f.enrolled,f.grant(),f.status,f.pulse);
  assert.equal((await f.run('tick')).state,'pollUnconfirmed');
  const first=await f.store.load();
  assert.equal(first.rapidoPoll,true);
  assert.equal(first.job.phase,'poll');
  assert.equal(first.bapeJob.phase,'poll');
  assert.notEqual(first.job.verifier,first.bapeJob.verifier);
  f.restart();
  f.replies.push(f.grant(),f.status,f.pulse);
  assert.equal((await f.run('tick')).state,'connected');
  assert.equal(requests.length,4);
  for(const pickup of ['chrome_bape_price','chrome_rapido_coupon']){
    const pair=requests.filter(row=>row.pickup_only===pickup);
    assert.equal(pair.length,2);
    assert.ok(pair[0].chrome_bape_price&&pair[0].chrome_rapido_coupon);
    assert.deepEqual(pair[0],pair[1]);
  }
  assert.equal((await f.store.load()).bapeJob,null);
  assert.equal((await f.store.load()).job,null);
});

for(const waiting of ['bape','rapido']){
  test(waiting+' 等待登录或回执异常不丢失另一原单，也不妨碍完成和重新接收',async()=>{
    const other=waiting==='bape'?'rapido':'bape';
    const field=waiting==='bape'?'bapeJob':'job',otherField=waiting==='bape'?'job':'bapeJob';
    const calls=[];
    let turn=0;
    const f=dual(async({job,persist,onlyBrand})=>{
      calls.push([turn,onlyBrand,job?.phase]);
      if(!turn)return persist(assigned(onlyBrand,onlyBrand===waiting?'login':'review'));
      if(onlyBrand===waiting){
        await persist({...job,revision:turn});
        throw Error('pending');
      }
      if(turn===1){await persist(null);return 'completed';}
      await persist({...assigned(other,'claim'),task_id:'new-order'});
    });
    await f.start();
    const view=await f.run('view');
    assert.equal(view.coupon,'login');
    assert.equal(Boolean(view.bape),waiting==='bape');
    assert.equal(view.taskTail,'original');
    f.restart();
    f.replies.push(f.grant(),f.status,f.pulse,f.status,f.pulse);
    turn=1;
    assert.equal((await f.run('tick')).state,'taskUnconfirmed');
    const after=await f.store.load();
    assert.deepEqual(after[field],{...assigned(waiting,'login'),revision:1});
    assert.equal(after[otherField],null);
    turn=2;
    await f.run('tick');
    const latest=await f.store.load();
    assert.deepEqual(latest[field],{...assigned(waiting,'login'),revision:2});
    assert.equal(latest[otherField].task_id,'new-order');
    assert.deepEqual(calls.filter(([,brand])=>brand===waiting).map(row=>row[2]),[undefined,'login','login']);
  });
}

test('长传期间下一次闹钟只推进另一原单，两个加密记录不会互相覆盖',{timeout:2500},async()=>{
  const gate={readers:new Set(),changing:false};
  const downloading=Promise.withResolvers(),release=Promise.withResolvers(),renewed=Promise.withResolvers();
  let downloads=0,reviews=0;
  const f=dual(async({job,onlyBrand,persist,onBape})=>{
    if(!job)return persist({...assigned(onlyBrand,onlyBrand==='bape'?'downloading':'review'),closed:onlyBrand!=='bape'});
    if(onlyBrand==='bape'){
      downloads++;onBape();downloading.resolve();
      await release.promise;
      return persist({...job,phase:'upload'});
    }
    await persist({...job,reviewed:{done:++reviews,total:9}});
    if(reviews===2)renewed.resolve();
  },gate);
  await f.start();
  f.replies.push(f.status,f.pulse);
  const transfer=f.run('tick');
  await downloading.promise;
  while((await f.store.load()).job.reviewed?.done!==1)await new Promise(resolve=>setTimeout(resolve,1));
  assert.equal(gate.changing,false);
  gate.readers.add('AF');
  f.advance(30);
  const view=await f.run('tick');
  assert.equal(view.coupon,'review');
  await renewed.promise;
  release.resolve();
  await transfer;
  const final=await f.store.load();
  assert.equal(downloads,1);
  assert.equal(final.bapeJob.phase,'upload');
  assert.deepEqual(final.job.reviewed,{done:2,total:9});
  assert.equal(gate.changing,false);
  assert.deepEqual([...gate.readers],['AF']);
});

test('旧版合并轮询未查明时先保留，恢复 BAPE 原单后再单独接收 Rapido',async()=>{
  const visits=[];
  const f=dual(async({job,onlyBrand,persist})=>{
    visits.push([onlyBrand,job?.phase]);
    if(job?.phase==='poll')await persist(assigned('bape','login'));
  });
  await f.start();
  visits.length=0;
  await f.store.save({...await f.store.load(),job:{phase:'poll',verifier:'original'}});
  f.restart();
  f.replies.push(f.grant(),f.status,f.pulse,f.status,f.pulse);
  assert.equal((await f.run('tick')).bape,true);
  assert.deepEqual(visits,[[undefined,'poll']]);
  await f.run('tick');
  assert.deepEqual(visits.slice(1),[['rapido',undefined],['bape','login']]);
  assert.deepEqual((await f.store.load()).bapeJob,assigned('bape','login'));
});

test('在 AF 已读取时独立推进商城，不接新的 Rapido，也不改活动占用',async()=>{
  const gate={readers:new Set(),changing:false},visits=[];
  const f=dual(async({onlyBrand,persist})=>{
    if(!gate.readers.size)return;
    visits.push([onlyBrand,gate.changing]);
    await persist(assigned(onlyBrand,'catalog'));
  },gate);
  await f.start();
  gate.readers.add('AF');
  f.replies.push(f.status,f.pulse);
  await f.run('tick');
  assert.deepEqual(visits,[['bape',false]]);
  assert.deepEqual([...gate.readers],['AF']);
  assert.equal((await f.store.load()).bapeJob.phase,'catalog');
});

test('换人立即中断两笔在途操作并保存各自停点，换回原人也不会自动重发',{timeout:2500},async()=>{
  const ready=Promise.withResolvers(),entered=[];
  const f=dual(async({onlyBrand,persist,signal})=>{
    await persist(assigned(onlyBrand,onlyBrand==='bape'?'submitting':'reading'));
    entered.push(onlyBrand);
    if(entered.length===2)ready.resolve();
    await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('owner'))));
  });
  await f.run('owner','synthetic-owner');
  await f.run('connect');
  f.replies.push(f.enrolled,f.grant(),f.status,f.pulse);
  const tick=f.run('tick');
  await ready.promise;
  const change=f.run('owner','other');
  assert.equal((await tick).state,'switched');
  assert.equal((await change).state,'switched');
  const frozen=await f.store.load();
  assert.equal(frozen.mode,'pauseUnconfirmed');
  assert.equal(frozen.job.phase,'uncertain');
  assert.equal(frozen.bapeJob.phase,'submitting');
  f.restart();
  await f.run('owner','synthetic-owner');
  assert.equal((await f.run('tick')).state,'pauseUnconfirmed');
  assert.equal(entered.length,2);
});

test('单品牌明确拒绝只冻结该品牌，核实状态不会额外领取另一品牌',async()=>{
  const visits=[];
  const f=dual(async({onlyBrand,persist,checkOnly})=>{
    visits.push([onlyBrand,checkOnly]);
    await persist({phase:'poll'});
    if(onlyBrand==='rapido'&&!checkOnly)return 'rapidoDenied';
    return persist(null);
  });
  await f.start();
  f.replies.push(f.status,f.pulse,f.status,f.pulse);
  await f.run('tick');
  assert.equal((await f.store.load()).rapidoDenied,true);
  await f.run('check');
  assert.equal((await f.store.load()).rapidoDenied,false);
  assert.deepEqual(visits,[['rapido',false],['bape',false],['bape',false],['rapido',true]]);
});

test('慢轮询期间先锋可先开始，采集前再次确认占用并保留原租约',async()=>{
  const gate={readers:new Set(),changing:false},locks=[];
  const f=dual(async({onlyBrand,job,persist})=>{
    if(onlyBrand==='bape')return;
    if(!job){
      await persist(assigned('rapido','start'));
      locks.push(gate.changing);
      gate.readers.add('AF');
    }
    await persist(assigned('rapido','reading'));
    locks.push(gate.changing);
    await persist({...assigned('rapido','upload'),closed:true});
    locks.push(gate.changing);
  },gate);
  await f.start();
  assert.deepEqual(locks,[false]);
  assert.deepEqual((await f.store.load()).job,assigned('rapido','start'));
  gate.readers.delete('AF');
  f.replies.push(f.status,f.pulse);
  await f.run('tick');
  assert.deepEqual(locks,[false,true,false]);
});

test('另一品牌的错单不得持久化，也不能覆盖已核实的原单',async()=>{
  const f=dual(async({persist,onlyBrand})=>{
    if(onlyBrand==='bape'){
      await persist({phase:'poll',verifier:'original'});
      await persist(assigned('rapido','claim'));
    }else await persist(assigned('rapido','review'));
  });
  await f.run('connect');
  f.replies.push(f.enrolled,f.grant(),f.status,f.pulse);
  assert.equal((await f.run('tick')).state,'pollUnconfirmed');
  const record=await f.store.load();
  assert.deepEqual(record.bapeJob,{phase:'poll',verifier:'original'});
  assert.deepEqual(record.job,assigned('rapido','review'));
});

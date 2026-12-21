import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough,Readable} from 'node:stream';
import {setImmediate} from 'node:timers/promises';
import {createPromotionPreview} from './rapido-preview.mjs';

const origin='http://127.0.0.1:19687';
const csrf='synthetic';
const prefix='/api/p3/v1/brands/842552234f8c9496f6c55ba2359ae221/rapido-promotion';
const preview=prefix+'-previews', list=prefix+'s', confirm=list+'/confirm', detail=list+'/detail';
const review='/api/p4/v1/rapido/promotion-reviews';
const input={
  name:'跨年促销', starts_at:'2026-12-31T22:01:30+08:00', ends_at:'2027-01-01T00:00:01+08:00',
  kind:'AMOUNT_OFF', tiers:[{threshold:'100',value:'10'}], scope:'SELECTED', codes:['A010','0012'],
};
const reference={activity_id:'0123456789abcdef'.repeat(2),version:1,standard_sha256:'a'.repeat(64)};

function fixture(t,real=false) {
  const worker=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
  const writes=[];
  worker.stdin.on('data',data=>writes.push(JSON.parse(data)));
  const service=createPromotionPreview(real?undefined:worker);
  t.after(()=>service.close());
  const grant=(module_id,application_id)=>({module_id,application_id,active:true,promotion_simulation:true,actions:['view','execute']});
  const state={signedOut:false,denied:false,isAdmin:false,session:new Set(),
    apps:[grant('P3','p3-rapido-promotion'),grant('P4','p4-rapido-review')]};
  async function post(path,body={},stream) {
    const bytes=Buffer.from(JSON.stringify(body));
    const req=stream??Readable.from([bytes]);
    req.method='POST';
    req.headers={origin,'x-csrf-token':csrf,'content-type':'application/json','content-length':String(bytes.length)};
    const replies=[];
    const json=(body,status=200)=>replies.push({status,body});
    assert.equal(await service.handle(req,{},new URL(path,origin),json,{origin,csrf,getAccess:()=>({...state})}),true);
    assert.equal(replies.length,1);
    return replies[0];
  }
  return {state,post,writes,worker,reply:()=>worker.stdout.write('{"status":200,"body":{"items":[]}}\n')};
}

test('view-only and admin preview stays read-only, and a known digest alone cannot confirm',async t=>{
  const {state,post,writes}=fixture(t);
  state.apps[0].actions=['view'];
  const draft=await post(preview,input);
  assert.equal(draft.status,200);
  const body={...reference,input,standard_sha256:draft.body.standard_sha256};
  assert.equal((await post(confirm,body)).status,403);
  state.apps[0].actions.push('execute');
  state.isAdmin=true;
  assert.equal((await post(preview,input)).status,200);
  for (const path of [list,detail,confirm,review]) assert.equal((await post(path,body)).status,403);
  state.isAdmin=false;
  assert.equal((await post(preview,{...input,codes:[]})).status,422);
  assert.deepEqual(await post(confirm,body),{status:409,body:{error:{code:'PREVIEW_CHANGED'}}});
  assert.deepEqual(writes,[]);
});

test('only a successful preview from this session enables the matching confirmation',async t=>{
  const {state,post,writes}=fixture(t);
  const draft=await post(preview,input);
  const body={...reference,input,standard_sha256:draft.body.standard_sha256};
  assert.ok(state.session.has(body.standard_sha256));
  assert.equal((await post(confirm,{...body,standard_sha256:'0'.repeat(64)})).status,409);
  state.session=new Set();
  assert.equal((await post(confirm,body)).status,409);
  state.signedOut=true;
  assert.equal((await post(confirm,body)).status,401);
  assert.deepEqual(writes,[]);
});

test('require active module, simulation, view and execute per application',async t=>{
  const {state,post,writes}=fixture(t);
  for (const [app,paths] of [[state.apps[0],[list,detail,confirm]],[state.apps[1],[review]]]) {
    const saved={...app};
    for (const patch of [{active:false},{module_id:'P1'},{application_id:'other'},{promotion_simulation:false},
      {actions:['view']},{actions:['execute']}]) {
      Object.assign(app,patch);
      for (const path of paths) assert.equal((await post(path,reference)).status,403);
      Object.assign(app,saved);
    }
  }
  assert.deepEqual(writes,[]);
});

test('revocation while reading a valid body stops confirmation before dispatch',async t=>{
  const {state,post,writes}=fixture(t);
  state.session.add(reference.standard_sha256);
  const stream=new PassThrough();
  const request=post(confirm,{},stream);
  stream.write('{"input":'+JSON.stringify(input)+',');
  await setImmediate();
  state.denied=true;
  stream.end(JSON.stringify(reference).slice(1));
  assert.equal((await request).status,403);
  assert.deepEqual(writes,[]);
});

test('a pending preview cannot approve an earlier confirmation or survive logout',async t=>{
  const {state,post,writes}=fixture(t);
  const stream=new PassThrough();
  const request=post(confirm,{},stream);
  const draft=await post(preview,input);
  stream.end(JSON.stringify({...reference,input,standard_sha256:draft.body.standard_sha256}));
  assert.equal((await request).status,409);
  const stale=post(preview,input);
  state.session=new Set();
  assert.equal((await stale).status,403);
  assert.equal(state.session.size,0);
  assert.deepEqual(writes,[]);
});

test('queued requests recheck the current grant and reject superseded sessions before dispatch',async t=>{
  const {state,post,writes,reply}=fixture(t);
  for (const reset of [false,true]) {
    state.session.add(reference.standard_sha256);
    const first=post(list);
    await setImmediate();
    const queued=Array.from({length:32},()=>post(confirm,{...reference,input}));
    await setImmediate();
    assert.deepEqual(writes.splice(0),[{action:'list',body:{}}]);
    if (reset) state.session=new Set([reference.standard_sha256]);
    else state.apps[0].actions=['view'];
    reply();
    assert.equal((await first).status,403);
    for (const result of await Promise.all(queued)) assert.equal(result.status,403);
    assert.deepEqual(writes,[]);
    state.apps[0].actions=['view','execute'];
  }
});

test('revoked P4 execution blocks only the queued review',async t=>{
  const {state,post,writes,reply}=fixture(t);
  const first=post(list);
  await setImmediate();
  const queued=post(review,reference);
  await setImmediate();
  state.apps[1].actions=['view'];
  reply();
  assert.equal((await first).status,200);
  assert.equal((await queued).status,403);
  assert.deepEqual(writes,[{action:'list',body:{}}]);
});

test('a failed pipe stops in-flight and queued calls without replay',async t=>{
  const {post,writes,worker}=fixture(t);
  const first=post(list);
  await setImmediate();
  const queued=post(review,reference);
  await setImmediate();
  worker.stdin.destroy(new Error('broken pipe'));
  assert.equal((await first).status,503);
  assert.equal((await queued).status,503);
  assert.deepEqual(writes,[{action:'list',body:{}}]);
});

test('aborted streams do not crash the service or send partial inputs',async t=>{
  const {post,writes,reply}=fixture(t);
  for (const path of [preview,confirm,review]) {
    const stream=new PassThrough();
    const request=post(path,{},stream);
    stream.destroy(new Error('client disconnected'));
    assert.equal((await request).status,400);
  }
  assert.deepEqual(writes,[]);
  const next=post(list);
  await setImmediate();
  reply();
  assert.equal((await next).status,200);
});

test('local P3 preview, Core confirmation, idempotent retry and P4 readback', {
  skip:!process.env.WORKSTATION_RAPIDO_CORE_FIXTURE,timeout:20000,
},async t=>{
  const {post}=fixture(t,true);
  const draft=await post(preview,input);
  assert.equal(draft.status,200);
  const ref={...reference,standard_sha256:draft.body.standard_sha256};
  const changed=await post(confirm,{...ref,input:{...input,name:'其他促销'}});
  assert.equal(changed.body.error.code,'PREVIEW_CHANGED');
  assert.deepEqual((await post(list)).body.items,[]);
  const body={...ref,input};
  const [saved,retried]=await Promise.all([post(confirm,body),post(confirm,body)]);
  assert.equal(saved.status,200,JSON.stringify(saved));
  assert.equal(saved.body.configuration,'VERIFIED');
  assert.deepEqual(retried,saved);
  assert.deepEqual(await post(detail,ref),saved);
  assert.equal((await post(list)).body.items.length,1);
  assert.equal((await post(review,ref)).body.reviews[0].outcome,'PASS');
});

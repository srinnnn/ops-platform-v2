import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
const src=readFileSync(new URL('./extension/background.js',import.meta.url),'utf8');
const binding={brand:'ANF',preparation_id:'demo',preview_sha256:'b'.repeat(64),activity_id:'P1'};
const origin='https://rscsiyu-sit.baozun.com';
const sender={id:'ext',origin,url:origin+'/workspace',frameId:0,tab:{id:2}};
function setup(mode='normal') {
  let listen,claimed;
  const ops=[];
  const runtime={id:'ext',onMessage:{addListener(fn){listen=fn;}}};
  const tabs={onRemoved:{addListener(){}},query:async()=>[{id:3}],async sendMessage(id,m){
    if(m.kind==='available')return {ok:true};
    if(m.kind==='check')return {ready:true};
    ops.push(m.op);
    if(m.op==='claim'){
      claimed=m.body.claim_id;
      if(mode==='lost')throw Error();
    }
    const status=claimed?'RUNNING':'QUEUED';
    return {ok:true,job:{...binding,status,claim_id:claimed,brand:mode==='wrong'?'HCO':'ANF'}};
  }};
  const ctx={chrome:{runtime,tabs},crypto:webcrypto,AbortController,AbortSignal,setTimeout,clearTimeout};
  runInNewContext(src+'\nthis.locate=locate;this.run=async task=>{this.selected=await locate(task)};',ctx);
  return {ops,ctx,listen,start:()=>new Promise(resolve=>listen({kind:'start',binding},sender,resolve))};
}
for(const mode of ['normal','lost','wrong'])test('接单并复核原任务 '+mode,async()=>{
  const t=setup(mode);
  const r=await t.start();
  await new Promise(r=>setImmediate(r));
  assert.equal(r.ok,mode!=='wrong');
  assert.deepEqual(t.ops,mode==='wrong'?['get']:mode==='lost'?['get','claim','get']:['get','claim']);
  assert.equal(t.ctx.selected,mode==='wrong'?undefined:3);
});
test('仅同一扩展的中台顶层允许接单',()=>{
  const t=setup();
  for(const override of [{id:'other'},{origin:'https://example.org'},{frameId:1},{tab:null}])
    assert.equal(t.listen({kind:'start',binding},{...sender,...override},()=>assert.fail()),undefined);
  assert.deepEqual(t.ops,[]);
});

test('两品牌同时建单，原任务结束后复查排队任务，重复送达和取消不重复领取',async()=>{
  const t=setup(),received=[];
  const next={...binding,brand:'HCO',preparation_id:'second',activity_id:'P2'};
  const cancelled={...next,preparation_id:'third'};
  const finished=[];
  t.ctx.chrome.tabs.sendMessage=async(id,m)=>{
    if (m.kind==='available') return {ok:true};
    const job=m.body.preparation_id==='second'?next:m.body.preparation_id==='third'?cancelled:binding;
    if (m.op==='claim') received.push(job.brand);
    return {ok:true,job:{...job,status:job===cancelled?'CANCELLED':m.op==='get'?'QUEUED':'RUNNING',claim_id:m.body.claim_id}};
  };
  t.ctx.run=()=>new Promise(resolve=>finished.push(resolve));
  await t.start();
  for (const b of [next,next,cancelled]) {
    const ack=await new Promise(resolve=>t.listen({kind:'start',binding:b},sender,resolve));
    assert.equal(ack.ok,true);
  }
  assert.deepEqual(received,['ANF']);
  finished[0]();
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(received,['ANF','HCO']);
  finished[1]();
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(received,['ANF','HCO']);
});

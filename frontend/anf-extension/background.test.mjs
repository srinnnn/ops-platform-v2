import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
const src=readFileSync(new URL('./extension/background.js',import.meta.url),'utf8').replace('export const activityGate','const activityGate');
const binding={brand:'ANF',preparation_id:'demo',preview_sha256:'b'.repeat(64),activity_id:'P1'};
const origin='https://rscsiyu-sit.baozun.com';
const sender={id:'ext',origin,url:origin+'/workspace',frameId:0,tab:{id:2}};
function setup(mode='normal') {
  let listen,claimed;
  const ops=[];
  const runtime={id:'ext',getURL:file=>'chrome-extension://ext/'+file,onMessage:{addListener(fn){listen=fn;}}};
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
  runInNewContext(src+'\nthis.gate=activityGate;this.locate=locate;this.run=async task=>{this.selected=await locate(task)};',ctx);
  return {ops,ctx,listen,start:()=>new Promise(resolve=>listen({kind:'start',binding},sender,resolve))};
}
test('P3 request accepts only same-extension top-level workspace and constrained fields',async()=>{
  const t=setup(), received=[];
  t.ctx.gate.clearance=async value=>{received.push(structuredClone(value));return {state:'unavailable'};};
  const message={kind:'clearance-start',brand_id:'e4df136a99874a164cf5910e8f8921c9',task_id:'task',execution_id:'execution',allow_claim:true};
  for(const bad of [{...sender,origin:'https://other.invalid'},{...sender,frameId:1},{...sender,id:'other'},
    {...sender,tab:{id:2,pendingUrl:'https://other.invalid'}}])
    assert.equal(t.listen(message,bad,()=>assert.fail()),undefined);
  assert.equal(t.listen({...message,extra:'value'},sender,()=>assert.fail()),undefined);
  const result=await new Promise(resolve=>assert.equal(t.listen(message,sender,resolve),true));
  assert.deepEqual(result,{state:'unavailable'});
  assert.deepEqual(received,[{brand_id:message.brand_id,task_id:'task',execution_id:'execution',allow_claim:true}]);
});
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

test('工作台尚未登记时从现有页面探测，只有本人扩展顶层的有效响应才显示已连接',async()=>{
  const t=setup();
  const {chrome}=t.ctx;
  const calls=[];
  const request=kind=>new Promise(resolve=>t.listen({kind},{id:'ext',url:'chrome-extension://ext/popup.html'},resolve));
  chrome.tabs.query=async ({url})=>url===origin+'/*' ? [{id:4,discarded:true},{id:5}] : [{id:3}];
  chrome.tabs.sendMessage=async (id,m,options)=>{
    calls.push([id,m.kind,options.frameId]);
    return {ok:id===5};
  };
  chrome.tabs.update=async (id,options)=>{
    assert.equal(id,5);
    assert.equal(options.active,true);
    return {windowId:6};
  };
  chrome.windows={update:async(id,options)=>{assert.equal(id,6);assert.equal(options.focused,true);}};
  assert.equal((await request('status')).deskOnline,true);
  assert.equal((await request('show-desk')).ok,true);
  assert.deepEqual(calls,[[5,'available',0],[5,'available',0],[5,'history',0]]);
  t.listen({kind:'desk-online'},sender,()=>{});
  chrome.tabs.query=async()=>[];
  assert.equal((await request('status')).deskOnline,false);
  assert.equal((await request('show-desk')).ok,false);
  assert.deepEqual(calls.slice(-2),[[2,'available',0],[2,'available',0]]);
  assert.deepEqual(t.ops,[]);
});

test('无法按域名筛选中台时只尝试现有活动页，不打开新页也不发送任务数据',async()=>{
  const t=setup(),tabs=t.ctx.chrome.tabs;
  tabs.query=async q=>{
    if (q.url===origin+'/*') throw Error('No host permission');
    return q.active&&q.currentWindow ? [{id:9}] : [];
  };
  tabs.sendMessage=async(id,m)=>{
    assert.equal(id,9);
    assert.deepEqual(structuredClone(m),{kind:'available'});
    return {ok:true};
  };
  const status=await new Promise(resolve=>t.listen({kind:'status'},{id:'ext',url:'chrome-extension://ext/popup.html'},resolve));
  assert.equal(status.deskOnline,true);
  assert.equal(status.pioneerOpen,false);
});

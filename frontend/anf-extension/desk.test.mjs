import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
import {webcrypto} from 'node:crypto';
import manifest from './extension/manifest.json' with {type:'json'};

const source = readFileSync(new URL('./extension/desk.js',import.meta.url),'utf8');
const origin = 'https://rscsiyu-sit.baozun.com';
const job = {type:'OPS_ANF_JOB_V2', requestId:'b'.repeat(32), brand:'ANF', activityId:'P1',
  preparation_id:'draft-1', preview_sha256:'a'.repeat(64)};
const rpc = {kind:'rpc', op:'claim', brand:'HCO', body:{activity_id:'P2'}};
function create({site=origin, child=false, accept=async()=>({ok:true}), locationState={}, fetcher, runtimeReply}={}) {
  const sent=[], posted=[], replies=[], handlers={}, intervals=new Map(), timers=new Map(), checks=[];
  let listener, counter=0;
  const window = {
    addEventListener:(type,fn)=>{handlers[type]=fn;},dispatchEvent:event=>checks.push(event.type),
    postMessage:(data,target)=>posted.push({data:structuredClone(data),target})
  };
  window.top = child ? {} : window;
  const runtime = {
    id:'extension-id', getManifest:()=>({version:manifest.version}), onMessage:{addListener:fn=>{listener=fn;}},
    sendMessage:async m=>{
      sent.push(structuredClone(m));
      if (m.kind==='start') return accept();
      if (runtimeReply) return runtimeReply(m);
    }
  };
  const schedule = entries => (fn,delay)=>{
    entries.set(++counter,{fn,delay});
    return counter;
  };
  runInNewContext(source,{window, Event, location:{origin:site,...locationState}, chrome:{runtime}, crypto:webcrypto,
    URLSearchParams, AbortSignal, fetch:fetcher,
    setInterval:schedule(intervals), clearInterval:id=>intervals.delete(id),
    setTimeout:schedule(timers), clearTimeout:id=>timers.delete(id)});
  return {sent,posted,replies,handlers,intervals,timers,checks,
    deliver:(data,extra)=>handlers.message({origin,source:window,data,...extra}),
    receive:(message,extra)=>listener(message,{id:runtime.id,...extra},reply=>replies.push(structuredClone(reply)))};
}

test('P3 bridge checks live Core owner and original task before sending only identifiers',async()=>{
  const brand='e4df136a99874a164cf5910e8f8921c9', requestId='1'.repeat(32), requests=[];
  const locationState={pathname:'/workspace/create',search:'?brand_id='+brand,href:origin+'/workspace/create?brand_id='+brand};
  const fetcher=async url=>{
    requests.push(url);
    return {status:200,json:async()=>url.endsWith('/me') ? {status:'ACTIVE',employee_id:'employee'} :
      {task_id:'task',state:'ACTIVE',execution:{task_id:'task',execution_id:'execution',source_application:'ops-p3-config',dispatch_state:'QUEUED'}}};
  };
  const x=create({locationState,fetcher,runtimeReply:async m=>m.kind==='desk-owner'?{ok:true}:{state:'unavailable'}});
  await x.deliver({type:'OPS_CLEARANCE_START_V1',requestId,brand_id:brand,task_id:'task',execution_id:'execution'});
  assert.deepEqual(requests,[origin+'/api/core/v1/me',origin+'/api/core/v1/me/clearance-tasks/task/binding?brand_id='+brand]);
  assert.deepEqual(x.sent.slice(1),[{kind:'desk-owner',employee_id:'employee'},
    {kind:'clearance-start',brand_id:brand,task_id:'task',execution_id:'execution',allow_claim:true}]);
  assert.deepEqual(x.posted.at(-1),{target:origin,data:{type:'OPS_CLEARANCE_RESULT_V1',requestId,state:'unavailable'}});
  await x.deliver({type:'OPS_CLEARANCE_START_V1',requestId,brand_id:brand,task_id:'task',execution_id:'execution',extra:true});
  assert.equal(requests.length,2);
});

test('source collection checks original Core scope before requesting plugin read',async()=>{
  const brand='e4df136a99874a164cf5910e8f8921c9',requestId='2'.repeat(32);
  const locationState={pathname:'/workspace/create',search:'?brand_id='+brand,href:origin+'/workspace/create?brand_id='+brand};
  const fetcher=async url=>({status:200,json:async()=>url.endsWith('/me')?{status:'ACTIVE',employee_id:'employee'}:
    {collection_id:'collection',employee_id:'employee',brand_id:brand,shop_id:'ANF0S01',state:'READY',expires_at:'2040-01-01T00:00:00Z'}});
  const x=create({locationState,fetcher,runtimeReply:async m=>m.kind==='desk-owner'?{ok:true}:{state:'unavailable'}});
  await x.deliver({type:'OPS_CLEARANCE_SOURCE_V1',requestId,brand_id:brand,collection_id:'collection'});
  assert.deepEqual(x.sent.slice(1),[{kind:'desk-owner',employee_id:'employee'},
    {kind:'clearance-source',brand_id:brand,collection_id:'collection'}]);
  assert.deepEqual(x.posted.at(-1),{target:origin,data:{type:'OPS_CLEARANCE_SOURCE_RESULT_V1',requestId,state:'unavailable'}});
});

test('仅顶层 SIT 工作台登记，单次心跳，隐藏停发，恢复重新登记',()=>{
  for(const config of [{child:true},{site:origin+'.invalid'}]) {
    const x=create(config);
    assert.equal(x.sent.length,0);
    assert.equal(x.handlers.message,undefined);
  }
  const x=create();
  x.handlers.pageshow();
  assert.deepEqual(x.sent,[{kind:'desk-online'}]);
  const [timer]=x.intervals.values();
  assert.equal(timer.delay,20000);
  timer.fn();
  x.handlers.pagehide();
  assert.equal(x.intervals.size,0);
  assert.equal(x.receive(rpc),undefined);
  x.handlers.pageshow();
  assert.equal(x.intervals.size,1);
  assert.deepEqual(x.sent,Array(3).fill({kind:'desk-online'}));
});

test('版本和任务回执绑定请求编号，只向扩展提交四个字段',async()=>{
  const x=create();
  const requestId='1'.repeat(32);
  await x.deliver({type:'OPS_ANF_PING_V1',requestId});
  await x.deliver({...job,type:'OPS_ANF_JOB_V1'});
  assert.equal(x.posted.length,0);
  await x.deliver({type:'OPS_ANF_PING_V2',requestId});
  await x.deliver({...job, extra:123});
  assert.deepEqual(x.posted,[
    {data:{type:'OPS_ANF_READY_V2',requestId, version:manifest.version},target:origin},
    {data:{type:'OPS_ANF_JOB_ACK_V2',requestId:job.requestId,ok:true},target:origin}
  ]);
  assert.deepEqual(x.sent[1],{kind:'start',binding:{brand:'ANF',activity_id:'P1',
    preparation_id:job.preparation_id,preview_sha256:job.preview_sha256}});
});

test('异源、其他窗口、无效请求和错误绑定均不向后台提交',async()=>{
  const x=create();
  await x.deliver(job,{source:{}});
  await x.deliver(job,{origin:origin+'.invalid'});
  await x.deliver({...job,requestId:'other'});
  assert.equal(x.posted.length,0);
  for(const bad of [{brand:'AF'},{activityId:'p1'},{preparation_id:[]},{preview_sha256:'bad'}]) {
    await x.deliver({...job,...bad});
    assert.equal(x.posted.at(-1).data.ok,false);
  }
  assert.equal(x.sent.length,1);
});

test('后台拒绝或连接失败时不重复提交',async()=>{
  for(const accept of [async()=>({ok:false}),async()=>{throw new Error('offline');}]) {
    const x=create({accept});
    await x.deliver(job);
    assert.equal(x.posted[0].data.ok,false);
    assert.equal(x.sent.length,2);
  }
});

test('仅在本窗口中台实际回应探测后报告可用，探测不携带任务信息',async()=>{
  const x=create();
  const ping={kind:'available'};
  x.receive(ping,{id:'other'});
  x.receive(ping,{tab:{id:3}});
  assert.equal(x.replies.length,0);
  assert.equal(x.receive(ping),true);
  assert.equal(x.replies.length,0);
  const id=x.posted[0].data.id;
  assert.match(id,/^[a-f0-9]{32}$/);
  assert.deepEqual(x.posted,[{target:origin,data:{type:'OPS_ANF_PROBE_V2',id}}]);
  const reply={type:'OPS_ANF_RPC_RESULT_V2',id,ok:true};
  await x.deliver(reply,{source:{}});
  await x.deliver(reply,{origin:'https://example.invalid'});
  await x.deliver({...reply,id:'wrong'});
  assert.equal(x.replies.length,0);
  await x.deliver(reply);
  assert.equal(x.timers.size,0);
  x.handlers.pagehide();
  x.receive(ping);
  assert.deepEqual(x.replies,[{ok:true}]);
  assert.equal(x.posted.length,1);
});

test('旧工作台未响应或已关闭均不可用，不接受迟到回执',async()=>{
  for (const closed of [false,true]) {
    const x=create();
    x.receive({kind:'available'});
    const [timer]=x.timers.values();
    assert.equal(timer.delay,1500);
    if (closed) x.handlers.pagehide();
    else timer.fn();
    assert.equal(x.timers.size,0);
    if (closed) x.handlers.pageshow();
    await x.deliver({type:'OPS_ANF_RPC_RESULT_V2',id:x.posted[0].data.id,ok:true});
    assert.deepEqual(x.replies,[{ok:false}]);
    assert.equal(x.posted.length,1);
  }
});

test('只接受扩展后台发起的指定操作',()=>{
  const x=create();
  x.receive(rpc,{id:'other'});
  x.receive(rpc,{tab:{id:4}});
  x.receive({...rpc,brand:'unknown'});
  x.receive({...rpc,op:'create'});
  x.receive({...rpc,kind:'other'});
  assert.equal(x.posted.length,0);
  for(const op of ['get','claim','progress','finish','fail']) {
    assert.equal(x.receive({...rpc,op}),true);
    const {data,target}=x.posted.at(-1);
    assert.match(data.id,/^[a-f0-9]{32}$/);
    assert.equal(target,origin);
    assert.deepEqual(data,{type:'OPS_ANF_RPC_V2',id:data.id,op,brand:rpc.brand,body:rpc.body});
  }
  assert.equal(new Set(x.posted.map(entry=>entry.data.id)).size,5);
});

test('并发回执按随机编号转交一次，过滤无关字段及跨窗口回复',async()=>{
  const x=create();
  x.receive(rpc);
  x.receive({...rpc,op:'progress'});
  const [a,b]=x.posted.map(entry=>entry.data.id);
  const reply={type:'OPS_ANF_RPC_RESULT_V2', id:b, ok:true, job:{stage:'READ'}, extra:1};
  await x.deliver(reply,{source:{}});
  await x.deliver(reply,{origin:'https://example.invalid'});
  await x.deliver({...reply,id:'unknown'});
  assert.equal(x.replies.length,0);
  await x.deliver(reply);
  await x.deliver(reply);
  await x.deliver({...reply,id:a,ok:false,status:403});
  assert.deepEqual(x.replies,[{ok:true,job:reply.job},{ok:false,status:403}]);
  assert.equal(x.timers.size,0);
});

test('超时或关闭页面后忽略迟到回执，不重放',async()=>{
  for(const hidden of [false,true]){
    const x=create();
    x.receive(rpc);
    const [timer]=x.timers.values();
    assert.equal(timer.delay,65000);
    if(hidden) x.handlers.pagehide();
    else timer.fn();
    assert.equal(x.timers.size,0);
    if(hidden) x.handlers.pageshow();
    await x.deliver({type:'OPS_ANF_RPC_RESULT_V2',id:x.posted[0].data.id,ok:true});
    assert.deepEqual(x.replies,[{ok:false}]);
    assert.equal(x.posted.length,1);
  }
});

test('只允许扩展本身请求在中台查看历史，不打开新窗口',()=>{
  const x=create();
  x.receive({kind:'history',brand:'HCO'},{tab:{id:4}});
  assert.equal(x.posted.length,0);
  x.receive({kind:'history',brand:'ANF'});
  assert.deepEqual(x.posted,[{data:{type:'OPS_ANF_HISTORY',brand:'ANF'},target:origin}]);
});

test('登录过期通知不附带身份信息，原页面的迟到回执失效',async()=>{
  const x=create();
  assert.equal(x.receive(rpc),true);
  const {id}=x.posted[0].data;
  await x.handlers['portal-auth-expired']();
  assert.deepEqual(x.sent.at(-1),{kind:'desk-expired'});
  await x.deliver({type:'OPS_ANF_RPC_RESULT_V2',id,ok:true,job:{stage:'VERIFY'}});
  assert.deepEqual(x.replies,[{ok:false,status:401}]);
  assert.equal(x.timers.size,0);
});

test('工作台已核实员工时仅转交必要编号，不透传操作、资料或登记信息',async()=>{
  const x=create(),confirm=x.handlers['portal-auth-confirmed'];
  assert.deepEqual(x.checks,['portal-auth-check']);
  for(const employee_id of [null,'',' ','a/b','a'.repeat(129),7])await confirm({detail:{employee_id}});
  assert.deepEqual(x.sent,[{kind:'desk-online'}]);
  await confirm({detail:{employee_id:'owner',action:'resume',name:'unneeded'}});
  assert.deepEqual(x.sent.at(-1),{kind:'desk-owner',employee_id:'owner'});
  x.handlers.pagehide();
  await confirm({detail:{employee_id:'other'}});
  assert.equal(x.sent.length,2);
  x.handlers.pageshow();
  assert.deepEqual(x.checks,['portal-auth-check','portal-auth-check']);
});

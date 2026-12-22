import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
import {setImmediate as settle} from 'node:timers/promises';

const script = name => readFileSync(new URL('./extension/'+name+'.js',import.meta.url),'utf8');
const origin = 'https://rscsiyu-sit.baozun.com';
const binding = {brand:'HCO', activity_id:'P101', preparation_id:'sample', preview_sha256:'c'.repeat(64)};
const capture = {brand:'HCO', activity_id:'P101', shop_id:'HCO0S01', total:103, evidence:{list_total:1}};
const worker = {id:'sample-extension'};
const event = () => {
  const listeners = [];
  return {addListener:fn=>listeners.push(fn), emit:(...args)=>listeners.map(fn=>fn(...args))};
};
function message(runtime, data, sender) {
  return new Promise((resolve,reject)=>{
    const handled = runtime.onMessage.emit(structuredClone(data),sender,value=>resolve(structuredClone(value)));
    if (!handled.includes(true)) reject(Error('No response'));
  });
}

// Synthetic job storage and browser transports only. The three extension scripts run unchanged.
function setup(t,{lose,deny=false}={}) {
  const tabs = new Map(), timers = new Map(), reads = [], operations = [], acknowledgments = [];
  const server = {...binding,status:'QUEUED',read:0,total:0};
  let timerId=0, created=0, claim, unavailable=false;
  const schedule = repeat => (fn,ms)=>{
    timers.set(++timerId,{fn,ms,repeat});
    return timerId;
  };
  const clear = key=>timers.delete(key);
  const clock = {setTimeout:schedule(false),setInterval:schedule(true),clearTimeout:clear,clearInterval:clear};
  async function tick(ms) {
    const matching = [...timers.entries()].filter(([,timer])=>timer.ms===ms);
    assert.ok(matching.length,'No timer for '+ms);
    for(const [key,timer] of matching) {
      if (!timer.repeat) clear(key);
      timer.fn();
    }
    await settle();
  }
  const runtime = () => ({...worker,getURL:file=>'chrome-extension://sample-extension/'+file,onMessage:event(),onConnect:event()});
  const background = runtime(), source = runtime();
  const connections=[];
  function connect(id,options) {
    assert.equal(id,3);
    assert.equal(options.frameId,0);
    let open=true;
    function endpoint(index) {
      return {name:options.name, sender:worker,onMessage:event(),onDisconnect:event(),
        postMessage(m) {
          const payload=structuredClone(m);
          queueMicrotask(()=>{if(open) pair[1-index].onMessage.emit(payload);});
        },
        disconnect() {
          if (!open) return;
          open=false;
          queueMicrotask(()=>pair[1-index].onDisconnect.emit());
        }};
    }
    const pair=[endpoint(0),endpoint(1)];
    connections.push(()=>{if(open){ open=false; pair.forEach(port=>port.onDisconnect.emit()); }});
    source.onConnect.emit(pair[1]);
    return pair[0];
  }
  const browser = {
    create(){created++;throw Error('Unexpected new page');},
    onRemoved:event(),connect,
    query:async()=>[{id:3,status:'complete'}],
    async sendMessage(id,data,options) {
      assert.equal(options.frameId,0);
      if (!tabs.has(id)) throw Error('Tab closed');
      return message(tabs.get(id).runtime,data,worker);
    }
  };
  t.after(()=>assert.equal(created,0));
  runInNewContext(script('background').replace('export const activityGate','const activityGate'),{chrome:{runtime:background,tabs:browser},crypto:webcrypto,
    AbortController,AbortSignal,...clock});
  tabs.set(3,{runtime:source});
  runInNewContext(script('source'),{
    chrome:{runtime:source},AbortController,AbortSignal,
    pioneerAPI:()=>({detail:async()=>{
      if (deny) throw Error('Denied');
      if (unavailable) throw Object.assign(Error('Sign in'),{code:'LOGIN_REQUIRED'});
      return {};
    }}),activityScope:()=>({}),
    collectReview:params=>new Promise((resolve,reject)=>{
      reads.push({...params,resolve,reject});
      params.signal.addEventListener('abort',()=>reject(params.signal.reason),{once:true});
    })
  });

  function desk(id) {
    const handlers={}, local=runtime();
    const sender={...worker,tab:{id},frameId:0,origin,url:origin+'/workspace'};
    local.sendMessage=m=>message(background,m,sender);
    const receive=data=>handlers.message({data,origin,source:window});
    const window={
      addEventListener:(name,fn)=>{handlers[name]=fn;},
      postMessage(data,target) {
        assert.equal(target,origin);
        if (data.type==='OPS_ANF_PROBE_V2') {
          queueMicrotask(()=>receive({type:'OPS_ANF_RPC_RESULT_V2',id:data.id,ok:true}));
          return;
        }
        if (data.type==='OPS_ANF_JOB_ACK_V2') acknowledgments.push(structuredClone(data));
        if (data.type!=='OPS_ANF_RPC_V2') return;
        const {op,body}=structuredClone(data);
        operations.push({tab:id,op,body});
        const conflict=()=>queueMicrotask(()=>receive({type:'OPS_ANF_RPC_RESULT_V2',id:data.id,ok:false,status:409}));
        if (op==='claim') {
          if (server.status!=='QUEUED') return conflict();
          claim=body.claim_id;
          server.status='RUNNING';
        }
        if (op!=='get' || 'claim_id' in body) {
          if (server.status!=='RUNNING' || !claim || claim!==body.claim_id) return conflict();
        }
        if (op==='progress' && body.read) Object.assign(server,{read:body.read,total:body.total});
        if (op==='finish') Object.assign(server,{status:'COMPLETED',total:body.capture.total,read:body.capture.total});
        if (op==='fail') server.status='FAILED';
        if (lose===op && (lose!=='progress'||id===1)) return;
        const job={...server,...(op==='claim'?{claim_id:claim}:{})};
        queueMicrotask(()=>receive({type:'OPS_ANF_RPC_RESULT_V2',id:data.id,ok:true,job}));
      }
    };
    window.top=window;
    tabs.set(id,{runtime:local,receive,handlers});
    runInNewContext(script('desk'),{chrome:{runtime:local},crypto:webcrypto,window,location:{origin},...clock});
  }
  desk(1);
  desk(2);
  const start=async(id=1,activityId=binding.activity_id)=>{
    const requestId=webcrypto.randomUUID().replaceAll('-','');
    await tabs.get(id).receive({...binding,activityId,requestId,type:'OPS_ANF_JOB_V2'});
    await settle();
    return acknowledgments.find(m=>m.requestId===requestId)?.ok;
  };
  const close=id=>{tabs.get(id).handlers.pagehide();tabs.delete(id);browser.onRemoved.emit(id);};
  return {start,close,reads,operations,tick,server,connections,
    expire:()=>tabs.get(1).handlers['portal-auth-expired'](),
    setLogin:loggedIn=>{unavailable=!loggedIn;},
    platforms:async()=>(await message(background,{kind:'status'},{...worker,url:background.getURL('popup.html')})).platforms,
    stage:async()=>(await message(background,{kind:'status'},{...worker,url:background.getURL('popup.html')})).stage,
    ops:()=>operations.map(row=>row.op)};
}

test('关闭建单页后另一工作台接收进度和结果，期间互斥，不重复接单',async t=>{
  const x=setup(t);
  assert.equal(await x.start(),true);
  x.close(1);
  assert.equal(await x.start(2,'P102'),false);
  assert.equal(await x.start(2),true);
  assert.equal(x.reads.length,1);
  x.reads[0].onProgress({read:100,total:103});
  await settle();
  await x.tick(10000);
  assert.equal(x.operations.at(-1).body.read,100);
  assert.equal(x.operations.at(-1).body.stage,'READ');
  x.reads[0].resolve(capture);
  await settle();
  assert.equal(await x.stage(),'COMPLETED');
  assert.deepEqual(x.ops(),['get','claim','progress','progress','finish']);
  assert.deepEqual(x.operations.map(m=>m.tab),[1,1,2,2,2]);
  assert.deepEqual(x.operations.at(-1).body.capture,capture);
});

for(const lose of ['claim','finish']) test(lose+' 回执超时后仅查询原任务，不重复写入',async t=>{
  const x=setup(t,{lose});
  const started=x.start();
  await settle();
  if (lose==='claim') await x.tick(65000);
  assert.equal(await started,true);
  x.reads[0].resolve(capture);
  await settle();
  if (lose==='finish') await x.tick(65000);
  assert.equal(await x.stage(),'COMPLETED');
  assert.deepEqual(x.ops(),lose==='claim'?['get','claim','get','progress','finish']:['get','claim','progress','finish','get']);
  const claim=x.operations[1].body.claim_id;
  assert.match(claim,/^[a-f0-9]{32}$/);
  assert.ok(x.operations.filter(m=>m.op!=='get').every(m=>m.body.claim_id===claim));
  if (lose==='finish') assert.ok(!('claim_id' in x.operations.at(-1).body));
  else assert.equal(x.operations[2].body.claim_id,claim);
});

test('写入后未收到结果，再查也未确认完成，保留待确认且不登记失败',async t=>{
  const x=setup(t,{lose:'finish'});
  await x.start();
  x.reads[0].resolve(capture);
  await settle();
  x.close(1);
  x.server.status='RUNNING';
  await settle();
  assert.equal(await x.stage(),'UNCONFIRMED');
  assert.equal(x.operations.at(-1).tab,2);
  assert.ok(!('claim_id' in x.operations.at(-1).body));
  assert.deepEqual(x.ops(),['get','claim','progress','finish','get']);
});

for(const terminal of ['CANCELLED','FAILED']) test('心跳遭拒后读回终态且不覆盖记录 '+terminal,async t=>{
  const x=setup(t);
  await x.start();
  x.server.status=terminal;
  await x.tick(10000);
  assert.ok(x.reads[0].signal.aborted);
  assert.equal(x.server.status,terminal);
  assert.equal(await x.stage(),terminal);
  assert.deepEqual(x.ops(),['get','claim','progress','get']);
  assert.ok(!('claim_id' in x.operations.at(-1).body));
});

test('等待 Pioneer 登录后自动继续，连接中断一次后仍在原任务完成',async t=>{
  const x=setup(t);
  assert.deepEqual(await x.platforms(),[]);
  x.setLogin(false);
  await x.start();
  assert.equal(await x.stage(),'LOGIN_REQUIRED');
  assert.deepEqual(await x.platforms(),[{name:'Pioneer',state:'signedOut'}]);
  assert.equal(x.reads.length,0);
  x.setLogin(true);
  await x.tick(5000);
  x.connections[0]();
  await settle();
  assert.ok(x.reads[0].signal.aborted);
  assert.equal(x.reads.length,2);
  assert.deepEqual(await x.platforms(),[{name:'Pioneer',state:'connected'}]);
  x.reads[1].resolve(capture);
  await settle();
  assert.equal(await x.stage(),'COMPLETED');
  assert.deepEqual(await x.platforms(),[]);
  assert.deepEqual(x.ops(),['get','claim','progress','finish']);
});

for(const mode of ['deny','fail','disconnect','timeout']) test('停止采集并登记失败 '+mode,async t=>{
  const x=setup(t,{deny:mode==='deny'});
  await x.start();
  if(mode==='fail') x.reads[0].reject(Error('Invalid scope'));
  if(mode==='disconnect') {
    x.connections[0]();
    await settle();
    x.connections[1]();
  }
  if(mode==='timeout') await x.tick(18*60000);
  await settle();
  assert.equal(await x.stage(),'FAILED');
  assert.ok(x.reads.every(r=>r.signal.aborted));
  assert.deepEqual(x.ops(),['get','claim','get','fail']);
  assert.equal(await x.start(2),false);
  assert.equal(x.operations.at(-1).op,'get');
});

test('上报过程中关闭建单页，另一中台页核实原领取后继续，未重放进度',async t=>{
  const x=setup(t,{lose:'progress'});
  await x.start();
  await x.tick(10000);
  x.close(1);
  await settle();
  assert.equal(x.reads[0].signal.aborted,false);
  assert.deepEqual(x.ops(),['get','claim','progress','get']);
  assert.equal(x.operations.at(-1).body.claim_id,x.operations[1].body.claim_id);
  x.reads[0].resolve(capture);
  await settle();
  assert.equal(await x.stage(),'COMPLETED');
});

test('核验进度回执丢失时关闭建单页，在另一工作台确认原领取后仅回传一次',async t=>{
  const x=setup(t,{lose:'progress'});
  await x.start();
  x.reads[0].resolve(capture);
  await settle();
  assert.equal(await x.stage(),'VERIFY');
  x.close(1);
  await settle();
  assert.equal(await x.stage(),'COMPLETED');
  assert.deepEqual(x.ops(),['get','claim','progress','get','finish']);
  assert.equal(x.operations[3].tab,2);
  assert.equal(x.operations[3].body.claim_id,x.operations[1].body.claim_id);
});

test('登录过期立即停止采集，清除活动摘要，不用其他页面继续回传或登记失败',async t=>{
  const x=setup(t);
  await x.start();
  assert.equal(x.reads.length,1);
  await x.expire();
  await settle();
  assert.equal(x.reads[0].signal.aborted,true);
  x.reads[0].resolve(capture);
  await settle();
  assert.equal(await x.stage(),'IDLE');
  assert.deepEqual(x.ops(),['get','claim']);
});

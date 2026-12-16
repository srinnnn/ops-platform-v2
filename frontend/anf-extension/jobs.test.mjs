import {installJobs} from './extension/jobs.js';
import {installRelay} from './extension/relay.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
const source = name=>readFileSync(new URL('./extension/'+name+'.js',import.meta.url),'utf8');
const origin = 'https://rscsiyu-sit.baozun.com';
const activityId='P33659';
const binding={brand:'HCO',activityId,preparation_id:'draft',preview_sha256:'b'.repeat(64)};
function event(){const f=[];return {addListener:cb=>f.push(cb),emit:(...args)=>f.forEach(cb=>cb(...args))};}
function setup(states,other=false){
  const id='ext',opened=[],updates=[],out=[],calls=[],readers=[];
  const runtime={id,onMessage:event(),onConnect:event()};
  const tabs={onRemoved:event(),
    create:async cfg=>{opened.push(cfg);return {id:opened.length};},
    get:async tab=>({url:opened[tab-1].url,status:'complete'}),
    update:async (tab,cfg)=>updates.push([tab,cfg]),
    query:async()=>other?[{id:2},{id:9}]:[{id:2}],
    sendMessage:async(tab,m)=>{calls.push([tab,m]);return states.shift()||'denied';},
    connect:tab=>{const port={tab,onMessage:event(),onDisconnect:event(),disconnect(){port.onDisconnect.emit();},postMessage(m){port.request=m;}};
      readers.push(port);return port;}};
  const context={chrome:{runtime,tabs,action:{onClicked:event()}},clearTimeout,setTimeout:(fn,ms)=>setTimeout(fn,ms===2000?1:ms)};
  const gate={readers:new Set(),changing:false};
  let expiry;
  const jobs=installJobs(context.chrome,gate,(cb,ms)=>{
    if(ms===45000){expiry=cb;return;}
    return context.setTimeout(cb,ms);
  });
  installRelay(context.chrome,gate);
  const sender={id,origin,frameId:0,tab:{id:42},url:origin+'/workspace'};
  const start=(from=sender)=>new Promise(resolve=>runtime.onMessage.emit({kind:'start-job',...binding},from,resolve));
  const attach=(tab=1)=>{
    const port={name:'anf-task',sender:{...sender,tab:{id:tab},url:origin+'/downloads#anf-job-v2'},
      onDisconnect:event(),onMessage:event(),postMessage:m=>out.push(m),disconnect(){port.closed=true;}};
    runtime.onConnect.emit(port);
    port.onMessage.emit({kind:'identify'});
    return port;
  };
  return {tabs,opened,start,attach,updates,out,calls,readers,runtime,gate,jobs,expire:()=>expiry()};
}
async function until(fn){for(let i=0;i<80&&!fn();i++)await wait(5);assert.ok(fn());}
test('进度页独立绑定，关闭建单页后只在新开的先锋页采集',async()=>{
  const x=setup(['login','other','loading','matched'],true);
  assert.equal(await x.start(),true);
  assert.equal(await x.start(),false);
  assert.equal(x.attach(3).closed,true);
  assert.equal(x.out.length,0);
  const p=x.attach();
  assert.deepEqual(structuredClone(x.out[0]),{kind:'binding',...binding});
  x.tabs.onRemoved.emit(42);
  assert.equal(x.opened.length,1);
  p.onMessage.emit({kind:'start'});p.onMessage.emit({kind:'start'});
  await until(()=>x.readers.length===1);
  assert.ok(x.out.some(m=>m.stage==='LOGIN_REQUIRED'));
  assert.ok(x.calls.every(([tab,m])=>tab===2&&m.allowSwitch===false));
  assert.equal(x.readers[0].request.activityId,activityId);
  x.readers[0].onMessage.emit({kind:'result',ok:true,capture:{total:8137}});
  assert.equal(x.out.at(-1).capture.total,8137);
});
test('无权限不采集，关闭后不再占用',async()=>{
  const x=setup(['denied']);
  await x.start();x.attach().onMessage.emit({kind:'start'});
  await until(()=>x.out.at(-1)?.kind==='result');
  assert.equal(x.out.at(-1).ok,false);assert.equal(x.readers.length,0);
});
test('任务页中断后不发起采集',async()=>{
  const x=setup(['matched']);await x.start();const p=x.attach();
  p.onMessage.emit({kind:'start'});p.onDisconnect.emit();await wait(20);
  assert.equal(x.readers.length,0);
});
test('采集中失效只重新查一次',async()=>{
  const x=setup(['matched','matched']);await x.start();x.attach().onMessage.emit({kind:'start'});
  for (let i=0;i<2;i++){
    await until(()=>x.readers.length===i+1);
    x.readers[i].onMessage.emit({kind:'result',ok:false,reason:'login',message:'请登录'});
  }
  await wait(10);assert.equal(x.readers.length,2);assert.equal(x.out.at(-1).ok,false);
});

for(const denyAt of [1,2,0]){
  test('进度页两次独立复核，拒绝阶段 '+denyAt,async()=>{
    const inPage=event(),out=[],toRelay=[],auth=[];
    const target=origin+'/downloads#anf-job-v2';
    const port={onDisconnect:event(),onMessage:event(),disconnect(){},postMessage:m=>toRelay.push(m)};
    const window={addEventListener:(name,cb)=>{if(name==='message')inPage.addListener(cb);},postMessage:m=>out.push(m.data)};
    window.top=window;
    const fetch=async(url,init)=>{
      auth.push(init.headers);
      return {status:auth.length===denyAt?403:200,json:async()=>({...binding,status:'RUNNING',activity_id:binding.activityId})};
    };
    runInNewContext(source('portal'),{window,chrome:{runtime:{id:'ext',connect:()=>port}},location:{origin,href:target},fetch,AbortController,
      clearInterval,setInterval:()=>1});
    const claim_id='c'.repeat(32);
    port.onMessage.emit({kind:'binding',...binding});
    inPage.emit({origin,source:window,data:{type:'OPS_ANF_WORKER',kind:'start',claim_id,extensionId:'other'}});
    assert.equal(auth.length,0);
    inPage.emit({origin,source:window,data:{type:'OPS_ANF_WORKER',kind:'start',claim_id,extensionId:'ext'}});
    await until(()=>toRelay.length||out.length>1);
    if(denyAt!==1){
      assert.equal(toRelay[0].kind,'start');
      port.onMessage.emit({kind:'result',ok:true,capture:{total:8137}});
      await until(()=>out.length>1);
    }
    assert.equal(auth.length,denyAt===1?1:2);
    assert.ok(auth.every(h=>h['X-Anf-Claim']===claim_id));
    assert.equal(out.at(-1).ok,!denyAt);
    if(denyAt)assert.ok(!JSON.stringify(out).includes('8137'));
  });
}

test('活动任务阻止换人且只能返回原进度页',async()=>{
  const x=setup([]);
  x.gate.changing=true;
  assert.equal(await x.start(),false);
  x.gate.changing=false;
  assert.equal(await x.start(),true);
  const port=x.attach();
  assert.equal(x.gate.readers.size,1);
  assert.equal(await x.jobs.focus(),true);
  x.opened[0].url=origin+'/workspace';
  assert.equal(await x.jobs.focus(),false);
  port.onDisconnect.emit();
  assert.equal(x.gate.readers.size,0);
});

test('进度页只连接未启动时超时释放，迟到的消息不影响下一单',async()=>{
  const x=setup(['matched']);
  await x.start();
  const old=x.attach();
  old.onMessage.emit({kind:'pulse'});
  x.expire();
  assert.equal(old.closed,true);
  assert.equal(x.gate.readers.size,0);
  assert.equal(await x.start(),true);
  old.onMessage.emit({kind:'start'});
  old.onDisconnect.emit();
  assert.equal(x.opened.length,2);
  const current=x.attach(2);
  current.onMessage.emit({kind:'start'});
  x.expire();
  assert.equal(x.jobs.active(),true);
  assert.equal(x.gate.readers.size,1);
  await until(()=>x.readers.length===1);
  current.onDisconnect.emit();
  assert.equal(x.gate.readers.size,0);
});

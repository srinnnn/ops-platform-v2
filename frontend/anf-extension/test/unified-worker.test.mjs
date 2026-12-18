import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setImmediate as settle} from 'node:timers/promises';
import {vault} from '../extension/vault.mjs';

const manifest=JSON.parse(readFileSync(new URL('../extension/manifest.json',import.meta.url),'utf8'));
const origin='https://rscsiyu-sit.baozun.com';
const id='single-extension';
const getURL=name=>'chrome-extension://'+id+'/'+name;
const user={id,url:getURL('popup.html')};
const optionsURL=getURL(manifest.options_ui.page);
const options={id,url:optionsURL,frameId:0,tab:{id:4,url:optionsURL}};
const desk={id,tab:{id:2},origin,url:origin+'/workspace',frameId:0};
const binding={brand:'HCO',activity_id:'P55',preparation_id:'prep-55',preview_sha256:'b'.repeat(64)};
const activity={kind:'start',binding};
const event=()=>{
  const handlers=[];
  return {addListener:fn=>handlers.push(fn),fire:(...args)=>handlers.map(fn=>fn(...args))};
};

// Exercise the actual module graph. Chrome dispatches a message to every
// matching listener, but each supported message must have a single responder.
test('统一后台守住两条接单路径，旧端口、重复任务和换人不触发第二次采集',{timeout:3000},async t=>{
  const runtime={id,getURL,getManifest:()=>manifest,onMessage:event(),onConnect:event(),onStartup:event(),onInstalled:event()};
  const send=(message,sender=message.action?options:user)=>new Promise((resolve,reject)=>{
    let count=0;
    const answered=runtime.onMessage.fire(message,sender,response=>{
      count++;
      resolve(structuredClone(response));
    });
    if(!count&&!answered.includes(true))reject(Error('message rejected'));
    assert.ok(answered.filter(Boolean).length<=1);
  });
  const approvals=[],operations=[],reads=[],notifications=[];
  runtime.sendMessage=async message=>notifications.push(message);
  const open=Promise.withResolvers();
  let scheduled=true,port;
  const tabs={
    onRemoved:event(),onUpdated:event(),query:async({url})=>[{id:url===origin+'/*'?2:3}],
    async create({url}) { approvals.push(url); await open.promise; },
    async sendMessage(tab,message,{frameId}){
      assert.equal(frameId,0);
      if(message.kind==='available')return {ok:tab===2};
      if(message.kind==='check')return {ready:tab===3};
      assert.equal(tab,2);
      operations.push(message.op);
      const status={get:'QUEUED',claim:'RUNNING',progress:'RUNNING',finish:'COMPLETED'}[message.op];
      return {ok:true,job:{...binding,status,claim_id:message.body.claim_id,total:1,read:1,
        ...(scheduled?{scheduled_for:'2027-01-01T00:00:00Z'}:{})}};
    },
    connect(tab,{frameId,name}){
      assert.deepEqual([tab,frameId,name],[3,0,'review']);
      port={onDisconnect:event(),onMessage:event(),postMessage:m=>reads.push(m),disconnect(){}};
      return port;
    }
  };
  let disk;
  t.mock.method(vault,'load',async()=>structuredClone(disk));
  t.mock.method(vault,'save',async value=>{disk=structuredClone(value);});
  t.mock.method(vault,'clear',async()=>{disk=undefined;});
  t.mock.method(globalThis,'fetch',async()=>assert.fail('unexpected device request'));
  globalThis.chrome={runtime,tabs,alarms:{onAlarm:event(),get:async()=>undefined,create:async()=>{}}};
  t.after(()=>{delete globalThis.chrome;open.resolve();});
  await import('../extension/'+manifest.background.service_worker);

  for(const name of ['anf-task','anf-portal']){
    const disconnect=t.mock.fn();
    runtime.onConnect.fire({name,sender:desk,disconnect});
    assert.equal(disconnect.mock.callCount(),1);
  }
  await assert.rejects(send({kind:'start-job',...binding},desk));
  await assert.rejects(send({kind:'status'},desk));
  await assert.rejects(send({kind:'status'},{id,url:getURL('other.html')}));
  await assert.rejects(send({action:'connect'},desk));
  await assert.rejects(send({action:'connect'},user));
  await assert.rejects(send({kind:'status'},options));
  assert.deepEqual(await send(activity,desk),{ok:false});
  assert.deepEqual(operations,['get']);
  await settle();
  scheduled=false;
  assert.deepEqual(await send(activity,desk),{ok:true});
  await settle();
  assert.equal((await send({kind:'status'})).stage,'ACTIVITY');
  assert.deepEqual(await send(activity,desk),{ok:true});
  assert.equal((await send({action:'connect'})).state,'reading');
  assert.equal((await send({action:'view'})).mode,'empty');
  assert.deepEqual(operations,['get','get','claim']);
  assert.deepEqual(reads,[{brand:'HCO',activityId:'P55'}]);
  assert.equal(approvals.length,0);
  port.onMessage.fire({kind:'result',capture:{brand:'HCO',activity_id:'P55',total:1,evidence:{peers:[]}}});
  await settle();
  assert.equal((await send({kind:'status'})).stage,'COMPLETED');
  assert.deepEqual(operations,['get','get','claim','progress','finish']);

  const pending=send({action:'connect'});
  while(!approvals.length)await settle();
  assert.equal((await send({kind:'status'})).stage,'IDLE');
  assert.deepEqual(await send(activity,desk),{ok:false});
  assert.equal(reads.length,1);
  assert.equal(operations.length,5);
  assert.equal(approvals.length,1);
  assert.ok(approvals[0].startsWith(origin+'/downloads?device_challenge='));
  open.resolve();
  const approval=await pending;
  assert.equal(approval.mode,'approving');
  assert.equal((await send({action:'cancel',handle:approval.handle})).state,'empty');
  assert.equal(disk,undefined);
  assert.equal(globalThis.fetch.mock.callCount(),0);

  const owner=employee_id=>({kind:'desk-owner',employee_id});
  await assert.rejects(send(owner('wrong'),user));
  await assert.rejects(send(owner('wrong'),{...desk,frameId:1}));
  await assert.rejects(send(owner('wrong'),{...desk,origin:'https://other.invalid'}));
  await assert.rejects(send(owner('invalid id'),desk));
  assert.deepEqual(await send(owner('original'),desk),{ok:true});
  assert.deepEqual(await send(activity,desk),{ok:true});
  await settle();
  assert.equal((await send({kind:'status'})).stage,'ACTIVITY');
  assert.deepEqual(await send({kind:'start',binding:{...binding,preparation_id:'pending'}},desk),{ok:true});
  await send(owner('original'),desk);
  assert.equal((await send({kind:'status'})).stage,'ACTIVITY');
  assert.deepEqual(notifications,[]);
  const before=operations.length;
  await send(owner('replacement'),desk);
  port.onMessage.fire({kind:'result',capture:{brand:'HCO',activity_id:'P55',total:1,evidence:{peers:[]}}});
  await settle();
  const status=await send({kind:'status'});
  assert.equal(status.stage,'IDLE');
  assert.equal(status.activityId,undefined);
  assert.equal(operations.length,before);
  assert.deepEqual(notifications,[{kind:'workstation-device-changed'}]);
  assert.equal(globalThis.fetch.mock.callCount(),0);
});

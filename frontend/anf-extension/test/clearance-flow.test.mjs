import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
import {webcrypto} from 'node:crypto';
import {vault} from '../extension/vault.mjs';
import manifest from '../extension/manifest.json' with {type:'json'};

const event=()=>{const listeners=[];return {addListener:fn=>listeners.push(fn),fire:(...args)=>listeners.map(fn=>fn(...args))};};
test('workspace to real worker stops before Core claim when shop adapter is unavailable',async t=>{
  const brand='e4df136a99874a164cf5910e8f8921c9',origin='https://rscsiyu-sit.baozun.com',id='fixture-extension';
  const getURL=name=>'chrome-extension://'+id+'/'+name;
  const runtime={id,getURL,getManifest:()=>manifest,onMessage:event(),onConnect:event(),onStartup:event(),onInstalled:event()};
  const sender={id,origin,url:origin+'/workspace/create?brand_id='+brand,frameId:0,tab:{id:2}};
  const requests=[],sent=[],posted=[],handlers={};
  const device='a'.repeat(32);
  let record={mode:'active',version:manifest.version,handle:'handle',binding:{origin,employee_id:'employee',resource_id:'device',
    resource_generation:1,expires_at:new Date(Date.now()+3600000).toISOString(),device_bearer:'opsd.'+device+'.'+'A'.repeat(43)}};
  t.mock.method(vault,'load',async()=>structuredClone(record));t.mock.method(vault,'save',async value=>{record=structuredClone(value);});
  t.mock.method(globalThis,'fetch',async()=>assert.fail('worker must not issue an online request'));
  globalThis.indexedDB={open(){const request={result:{createObjectStore(){},close(){},transaction(){
    const tx={objectStore:()=>({getAll(){return {result:[]};}})};queueMicrotask(()=>tx.oncomplete());return tx;
  }}};queueMicrotask(()=>{request.onupgradeneeded();request.onsuccess();});return request;}};
  globalThis.IDBKeyRange={bound:(lower,upper)=>({lower,upper})};
  globalThis.chrome={runtime,tabs:{onRemoved:event(),onUpdated:event(),query:async()=>[]},
    alarms:{onAlarm:event(),get:async()=>undefined,create:async()=>{},clear:async()=>{}},permissions:{getAll:async()=>({origins:[]})}};
  t.after(()=>{delete globalThis.chrome;delete globalThis.indexedDB;delete globalThis.IDBKeyRange;});
  runtime.sendMessage=async message=>{
    sent.push(structuredClone(message));
    if(message.kind==='desk-online')return {ok:true};
    return new Promise((resolve,reject)=>{
      const handled=runtime.onMessage.fire(message,sender,resolve);
      if(!handled.includes(true))reject(Error('message rejected'));
    });
  };
  await import('../extension/worker.mjs');
  const window={top:null,addEventListener:(name,fn)=>{handlers[name]=fn;},dispatchEvent(){},
    postMessage:(data,target)=>posted.push({data:structuredClone(data),target})};window.top=window;
  const read=async url=>{
    requests.push(url);
    return {status:200,json:async()=>url.endsWith('/me')?{status:'ACTIVE',employee_id:'employee'}:
      {task_id:'task',state:'ACTIVE',execution:{task_id:'task',execution_id:'execution',source_application:'ops-p3-config',dispatch_state:'QUEUED'}}};
  };
  const source=readFileSync(new URL('../extension/desk.js',import.meta.url),'utf8');
  runInNewContext(source,{window,Event,location:{origin,pathname:'/workspace/create',search:'?brand_id='+brand,href:sender.url},
    chrome:{runtime},crypto:webcrypto,URLSearchParams,AbortSignal,fetch:read,
    setInterval:()=>1,clearInterval(){},setTimeout,clearTimeout});
  await handlers.message({source:window,origin,data:{type:'OPS_CLEARANCE_START_V1',requestId:'1'.repeat(32),
    brand_id:brand,task_id:'task',execution_id:'execution'}});
  assert.equal(requests.length,2);
  assert.deepEqual(sent.map(x=>x.kind),['desk-online','desk-owner','clearance-start']);
  assert.deepEqual(posted.at(-1),{target:origin,data:{type:'OPS_CLEARANCE_RESULT_V1',requestId:'1'.repeat(32),state:'unavailable'}});
  assert.equal(globalThis.fetch.mock.callCount(),0);
});

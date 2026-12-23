import test from 'node:test';
import assert from 'node:assert/strict';
import {vault} from '../extension/vault.mjs';
import manifest from '../extension/manifest.json' with {type:'json'};

const event=()=>{const listeners=[];return {addListener:fn=>listeners.push(fn),fire:(...args)=>listeners.map(fn=>fn(...args))};};
test('worker source refuses P3 before claim when trusted Pioneer adapter is unavailable',async t=>{
  const id='fixture-extension',origin='https://rscsiyu-sit.baozun.com', getURL=name=>'chrome-extension://'+id+'/'+name;
  const runtime={id,getURL,getManifest:()=>manifest,onMessage:event(),onConnect:event(),onStartup:event(),onInstalled:event(),
    sendMessage:async()=>{}};
  const desk={id,origin,url:origin+'/workspace/create',frameId:0,tab:{id:2}};
  const device='a'.repeat(32);
  let record={mode:'active',version:manifest.version,handle:'handle',binding:{origin,employee_id:'employee',resource_id:'device',
    resource_generation:1,expires_at:new Date(Date.now()+3600000).toISOString(),device_bearer:'opsd.'+device+'.'+'A'.repeat(43)}};
  t.mock.method(vault,'load',async()=>structuredClone(record));
  t.mock.method(vault,'save',async value=>{record=structuredClone(value);});
  t.mock.method(globalThis,'fetch',async()=>assert.fail('no Core or business request is allowed'));
  globalThis.indexedDB={open(){
    const request={result:{createObjectStore(){},close(){},transaction(){
      const tx={objectStore:()=>({getAll(){return {result:[]};}})};queueMicrotask(()=>tx.oncomplete());return tx;
    }}};queueMicrotask(()=>{request.onupgradeneeded();request.onsuccess();});return request;
  }};
  globalThis.IDBKeyRange={bound:(lower,upper)=>({lower,upper})};
  globalThis.chrome={runtime,tabs:{onRemoved:event(),onUpdated:event(),query:async()=>[]},
    alarms:{onAlarm:event(),get:async()=>undefined,create:async()=>{},clear:async()=>{}},
    permissions:{getAll:async()=>({origins:[]})}};
  t.after(()=>{delete globalThis.chrome;delete globalThis.indexedDB;delete globalThis.IDBKeyRange;});
  await import('../extension/worker.mjs');
  const send=message=>new Promise((resolve,reject)=>{
    const handled=runtime.onMessage.fire(message,desk,resolve);
    if(!handled.includes(true))reject(Error('message rejected'));
    assert.ok(handled.filter(Boolean).length<=1);
  });
  assert.deepEqual(await send({kind:'desk-owner',employee_id:'employee'}),{ok:true});
  assert.deepEqual(await send({kind:'clearance-start',brand_id:'e4df136a99874a164cf5910e8f8921c9',
    task_id:'task',execution_id:'execution',allow_claim:true}),{state:'unavailable'});
  assert.deepEqual(await send({kind:'clearance-source',brand_id:'e4df136a99874a164cf5910e8f8921c9',
    collection_id:'collection'}),{state:'unavailable'});
  assert.equal(globalThis.fetch.mock.callCount(),0);
});

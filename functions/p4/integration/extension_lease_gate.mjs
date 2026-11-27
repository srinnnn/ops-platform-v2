// Synthetic extension-side checks; this is not a loaded browser extension.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
const [source,tool]=process.argv.slice(2);
const tid='synthetic_task', bytes=new TextEncoder().encode('synthetic standard');
const sha=createHash('sha256').update(bytes).digest('hex');
let current={task_id:tid,tool,standard_sha256:sha};
let failure=false, calls=[];
globalThis.location={href:'chrome-extension://synthetic/app.html?p4_task='+tid};
const storage=new Map();globalThis.sessionStorage={getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value)};
const durable={};
globalThis.chrome={storage:{local:{get:async()=>({...durable}),set:async v=>Object.assign(durable,v),remove:async k=>{delete durable[k];}}},runtime:{sendNativeMessage(host,message,callback){
  calls.push(message);callback(failure?{ok:false,error:'CORE_START_NOT_CONFIRMED'}:{ok:true,result:current});
}}};
const dir={async getFileHandle(){return {async getFile(){return {async arrayBuffer(){return bytes.buffer;}};}};}};
const manifest={inputs:[{role:tool==='columbia'?'brand':'price',snapshot:'standard',sha256:sha}]};
const {bindP4,confirmP4Bound}=await import(pathToFileURL(source+'/p4-link.js'));
manifest.p4_binding=await bindP4(tool,manifest,dir);
location.href='chrome-extension://synthetic/app.html';
assert.equal((await bindP4(tool,manifest,dir)).task_id,tid);
await confirmP4Bound(tool,manifest,dir);
failure=true;
await assert.rejects(()=>confirmP4Bound(tool,manifest,dir),/P4/);
failure=false;current={...current,task_id:'other'};
await assert.rejects(()=>confirmP4Bound(tool,manifest,dir),/P4/);
await assert.rejects(()=>bindP4(tool,manifest,dir),/P4/);
current={task_id:tid,tool,standard_sha256:sha};
{
  const originalRpc=chrome.runtime.sendNativeMessage;
  storage.clear();
  const restarted=await import(pathToFileURL(source+'/p4-link.js').href+'?restart');
  chrome.runtime.sendNativeMessage=(_host,message,callback)=>callback({ok:true,result:{task_id:message.task_id,released:false}});
  await assert.rejects(()=>restarted.bindP4(tool,manifest,dir),/P4/);
  assert.equal(Object.keys(durable).length,1);
  chrome.runtime.sendNativeMessage=(_host,message,callback)=>callback({ok:true,result:{task_id:'another-task',released:true}});
  await assert.rejects(()=>restarted.bindP4(tool,manifest,dir),/P4/);
  assert.equal(Object.keys(durable).length,1);
  chrome.runtime.sendNativeMessage=(_host,message,callback)=>callback({ok:false,error:'CORE_UNAVAILABLE'});
  await assert.rejects(()=>restarted.bindP4(tool,manifest,dir),/P4/);
  assert.equal(Object.keys(durable).length,1);
  chrome.runtime.sendNativeMessage=(_host,message,callback)=>callback({ok:true,result:{task_id:message.task_id,released:true}});
  assert.equal(await restarted.bindP4(tool,manifest,dir),null);
  assert.equal(Object.keys(durable).length,0);
  chrome.runtime.sendNativeMessage=originalRpc;
}
if(tool==='columbia'){
  const {Collector}=await import(pathToFileURL(source+'/collector.js'));
  let injected=0, navigated=0;
  chrome.tabs={async get(){return {url:'https://master.weimob.com/',status:'complete'};},async update(){navigated++;}};
  chrome.scripting={async executeScript(){injected++;return [];}};
  failure=true;
  const collector=new Collector(1,async()=>{},()=>{},()=>confirmP4Bound(tool,manifest,dir));
  await assert.rejects(()=>collector.invoke('synthetic'),/P4/);
  await assert.rejects(()=>collector.navigate('https://master.weimob.com/'),/P4/);
  assert.equal(injected,0);assert.equal(navigated,0);
}
assert.ok(calls.length>=4);
// A missing Native Host reply must reject rather than hang. Accelerate only
// this final timeout assertion; no task is retried or automatically released.
const nativeSetTimeout=globalThis.setTimeout;
globalThis.setTimeout=fn=>nativeSetTimeout(fn,0);
chrome.runtime.sendNativeMessage=()=>{};
try{await assert.rejects(()=>confirmP4Bound(tool,manifest,dir),/超时/);}
finally{globalThis.setTimeout=nativeSetTimeout;}
console.log('EXTENSION_LEASE_GATE_SYNTHETIC_OK '+tool);

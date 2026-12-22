import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {promotionReader} from '../extension/rapido-promotion.mjs';

const {JSDOM}=createRequire(new URL('../../frontend/package.json',import.meta.url))('jsdom');
const source=readFileSync(new URL('../extension/desk.js',import.meta.url),'utf8');
const desk='https://rscsiyu-sit.baozun.com';
const shop='https://innoadmin.innourl.cn';
const path='/inno/promotion_rule.php';
const brand='842552234f8c9496f6c55ba2359ae221';
const task_id='1'.repeat(32),claim_id='2'.repeat(32),employee_id='operator';
const message={type:'ops-rapido-promotion',task_id,employee_id};
const api=desk+'/api/p4/v1/rapido/promotion-reader/';
const subject='<span class="login_brand">三星法绅</span>';
export {desk,shop,path,brand,task_id,claim_id,employee_id,message,subject};

// Use separate desk, worker and merchant globals. Every request is intercepted
// here and all browser APIs are synthetic, without network or a Chrome profile.
export function create(t,options={}) {
  const location=new URL(options.url??desk+'/workspace/workbench-p3?brand_id='+brand);
  const {window:merchant}=new JSDOM(options.subject??subject,{url:shop+path});
  const document=merchant.document;
  Object.defineProperty(document,'cookie',{get(){throw Error('unexpected credential read');}});
  Object.defineProperty(merchant.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
  merchant.HTMLElement.prototype.checkVisibility=function(){return !this.closest('[hidden]');};
  const merchantBefore=document.documentElement.outerHTML;
  const writes=[],pageMessages=[],queries=[],workers=[],injections=[],failures=[],auth=[];
  const handlers={},listeners=[],gate={readers:new Set(),changing:options.changing};
  const deskTab={id:41,url:location.href};
  const shopTab={id:42,url:shop+path,status:'complete'};
  const sender=(tab,origin)=>({tab,id:'extension',origin,url:tab.url,frameId:0,documentId:'doc-'+tab.id});
  const controls={writes,pageMessages,queries,workers,injections,failures,auth,handlers,gate,options};
  function send(data,from) {
    return new Promise(resolve=>{
      const responds=listener(structuredClone(data),from,reply=>resolve(structuredClone(reply)));
      if (!responds) resolve(undefined);
    });
  }
  const window={
    addEventListener:(kind,callback)=>{handlers[kind]=callback;},
    postMessage:(data,target)=>pageMessages.push({data:structuredClone(data),target})
  };
  window.top=window;
  const browser={
    runtime:{id:'extension'},
    permissions:{contains:async grant=>{
      if (JSON.stringify(grant)!==JSON.stringify({origins:[shop+'/*'],permissions:['scripting']})) failures.push(grant);
      return options.allow!==false;
    }},
    tabs:{
      query:async()=>options.tabs??[shopTab],
      sendMessage:async(id,m,scope)=>{
        if (id!==41 || scope.documentId!=='doc-41') failures.push(scope);
        return new Promise(resolve=>{
          if (listeners[0](m,{id:'extension'},resolve)!==true) resolve(undefined);
        });
      }
    },
    scripting:{executeScript:async({target,func,world,args})=>{
      injections.push({target,world});
      const result=await runInNewContext('('+func.toString()+')(...args)',{
        args:structuredClone(args),document,window:merchant,location:merchant.location,AbortSignal,URLSearchParams,
        chrome:{runtime:{sendMessage:m=>send(m,sender(shopTab,shop))}},
        fetch:async(url,init)=>{
          const n=queries.push({url,method:init.method,body:init.body?.toString(),mode:init.mode,
            credentials:init.credentials,redirect:init.redirect,referrerPolicy:init.referrerPolicy});
          await options.onQuery?.(controls,n);
          const result=options.responses[n-1];
          return {status:options.status??200,url:shop+url,redirected:false,text:async()=>result,json:async()=>result};
        }
      });
      return [{frameId:0,documentId:options.documentId??'doc-42',result:structuredClone(result)}];
    }}
  };
  const listener=options.install?options.install(browser):promotionReader(browser,gate);
  const runtime={id:'extension',onMessage:{addListener:fn=>listeners.push(fn)},
    sendMessage:async m=>{
      if(m.kind!=='rapido-promotion') return;
      workers.push(structuredClone(m));
      return send(m,{...sender(deskTab,desk),...options.sender});
    }};
  const cookieStore={get:async name=>{
    if(name!=='__Host-ops-core-csrf') failures.push(name);
    return options.csrf===false?null:{value:'fixture%2Bcsrf'};
  }};
  async function fetch(url,init) {
    if(url===desk+'/api/core/v1/me' && init.method==='GET') {
      auth.push(true);
      if (options.forward) return options.forward(url,'me');
      return {status:200,json:async()=>({status:'ACTIVE',employee_id:options.employee??employee_id})};
    }
    if (!url.startsWith(api) || init.method!=='POST' || init.headers['X-CSRF-Token']!=='fixture+csrf' ||
        init.mode!=='same-origin' || init.credentials!=='same-origin' || init.redirect!=='error') failures.push(url);
    const operation=url.slice(api.length);
    writes.push({operation,body:JSON.parse(init.body)});
    if(options.forward) return options.forward(url,operation,JSON.parse(init.body));
    if(options.interrupt===operation) throw Error('lost response');
    const claim={task_id,claim_id,employee_id,action:'catalog',scope:null,...options.claim};
    return {status:options.reject===operation?409:200,url,redirected:false,json:async()=>claim};
  }
  runInNewContext(source,{window,chrome:{runtime},location,URLSearchParams,AbortSignal,cookieStore,fetch,
    Event,setInterval:()=>1,clearInterval:()=>{}});
  t.after(()=>{
    assert.equal(document.documentElement.outerHTML,merchantBefore);
    assert.deepEqual(failures,[]);
    assert.equal(gate.readers.size,0);
    for(const {target,world} of injections){
      assert.equal(world,'ISOLATED');
      assert.equal(target.tabId,42);
      assert.ok(target.frameIds?.join()==='0'||target.documentIds?.join()==='doc-42');
    }
    for(const q of queries){
      assert.equal(q.mode,'same-origin');
      assert.equal(q.credentials,'same-origin');
      assert.equal(q.redirect,'error');
      assert.equal(q.referrerPolicy,'no-referrer');
    }
    for(const {data,target} of pageMessages){
      assert.equal(target,desk);
      assert.deepEqual(data,{type:'ops-rapido-promotion-receipt',task_id:options.taskId??task_id,phase:data.phase});
    }
  });
  t.after(()=>merchant.close());
  return {...controls,trigger:(data=message,overrides={})=>handlers.message({source:window,origin:desk,data,...overrides})};
}

// The HTTP test keeps its synthetic Core session in Python. Only the request
// body and a fixed operation cross the pipe, never an address or credentials.
async function runBridge() {
  const input=createInterface({input:process.stdin,crlfDelay:Infinity});
  const lines=input[Symbol.asyncIterator]();
  const read=async()=>JSON.parse((await lines.next()).value);
  const send=value=>process.stdout.write(JSON.stringify(value)+'\n');
  const after=[];
  const timeout=setTimeout(()=>process.exit(124),45000);
  try {
    const config=await read();
    const listeners=[];
    const inert={addListener(){}};
    globalThis.fetch=async()=>{throw Error('unexpected network request');};
    const x=create({after:fn=>after.push(fn)},{
      url:desk+'/workspace/workbench-'+config.module+'?brand_id='+brand,
      responses:config.responses,taskId:config.task_id,
      subject:config.wrongSubject?subject.replace('三星法绅','其他主体'):subject,
      install(browser) {
        globalThis.chrome=browser;
        Object.assign(browser.runtime,{
          getManifest:()=>JSON.parse(readFileSync(new URL('../extension/manifest.json',import.meta.url),'utf8')),
          getURL:name=>'chrome-extension://extension/'+name,onConnect:inert,onStartup:inert,onInstalled:inert,
          onMessage:{addListener:fn=>listeners.push(fn)}
        });
        Object.assign(browser.tabs,{onRemoved:inert,onUpdated:inert});
        browser.alarms={onAlarm:inert};
        return (...args)=>listeners.some(fn=>fn(...args)===true);
      },
      async forward(url,op,body) {
        assert.ok(['me','claim','complete','fail'].includes(op));
        assert.equal(url,op==='me'?desk+'/api/core/v1/me':api+op);
        send({op,body});
        const response=await read();
        return {url,status:response.status,redirected:false,json:async()=>response.body};
      }
    });
    await import('../extension/worker.mjs');
    const {activityGate}=await import('../extension/background.js');
    const event={...message,employee_id:'user',task_id:config.task_id};
    await Promise.all([x.trigger(event),x.trigger(event)]);
    assert.equal(activityGate.readers.size,0);
    send({op:'done',phases:x.pageMessages.map(m=>m.data.phase),
      queries:x.queries.map(q=>[q.method,q.url,q.body])});
  } finally {
    clearTimeout(timeout);
    input.close();
    for(const fn of after) fn();
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await runBridge();

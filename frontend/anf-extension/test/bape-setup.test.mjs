import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { vault } from '../extension/vault.mjs';
import manifest from '../extension/manifest.json' with {type:'json'};

const source=readFileSync(new URL('../extension/desk.js',import.meta.url),'utf8');
const origin='https://rscsiyu-sit.baozun.com';
const meURL=origin+'/api/core/v1/me';
const brand='b3fcfcc319ba669fae2a92780cc62601';
const listURL=meURL+'/device-bindings?brand_id='+brand+'&application_id=p4-bape-price-verification&client=chrome';
const id='test-extension', getURL=file=>'chrome-extension://'+id+'/'+file;
const popup={id,url:getURL('popup.html')};
const desk={id,origin,url:origin+'/workspace',tab:{id:7,active:true},frameId:0,documentId:'test-document'};
const request={type:'OPS_BAPE_SETUP_V1',requestId:'2'.repeat(32)};
const message={kind:'bape-setup'};
const person='test-employee', binding_id='a'.repeat(32), resource_id='b'.repeat(32);
const expires_at=new Date(Date.now()+3600000).toISOString();
const device={origin,employee_id:person,resource_id,resource_generation:2,expires_at,
  device_bearer:'opsr.'+binding_id+'.'+'x'.repeat(43)};
const active={mode:'active',binding:device,version:manifest.version,handle:'test',polling:true};
const eligible={employee_id:person,binding_id,resource_id,resource_generation:2,expires_at,
  client:'chrome',revoked:false,redeemed:true,ready_brand_ids:[brand],device_name:'synthetic'};

// Connect the actual isolated script, worker and encrypted store boundary.
// Server and Chrome APIs are synthetic. No workstation actions are permitted.
test('BAPE 店 22 的弹窗和工作台共用只读诊断',{timeout:5000},async t=>{
  const handlers={}, listeners=[], calls=[], posted=[], options=[], mutations=[];
  const write=async()=>{mutations.push('write');throw Error();};
  const event={addListener(){}};
  let record, permission, items, me, read, deskListener, tabs, siteChecks=0, shop;
  const merchant={id:37,active:false,status:'complete',url:'https://weisas-admin.baozun.com/newframe/#/dashboard'};
  function reset(){
    record=active;permission=true;items=[eligible];tabs=[desk.tab];shop={operator:'10'};
    me={employee_id:person,status:'ACTIVE'};
    read=async url=>({status:200,json:async()=>url===meURL?me:{items}});
    calls.length=posted.length=siteChecks=0;
  }
  reset();
  const send=(m,sender=popup)=>new Promise((resolve,reject)=>{
    let replied=false;
    const results=listeners.map(fn=>fn(m,sender,reply=>{replied=true;resolve(structuredClone(reply));}));
    if(!replied&&!results.includes(true))reject(Error('rejected'));
    assert.ok(results.filter(Boolean).length<=1);
  });
  const runtime={id,getURL,getManifest:()=>manifest,onConnect:event,onStartup:event,onInstalled:event,
    onMessage:{addListener:fn=>listeners.push(fn)},openOptionsPage:async(...args)=>options.push(args)};
  const browser=globalThis.chrome={runtime,alarms:{onAlarm:event,create:write,clear:write},
    scripting:{executeScript:async({target,args})=>{
      assert.equal(target.tabId,merchant.id);
      assert.equal(args[0],'identity');
      return [{frameId:0,documentId:'merchant',result:shop}];
    }},
    tabs:{onRemoved:event,create:async params=>{
        assert.deepEqual(params,{url:getURL('options.html')+'#bape'});
        options.push(params);
      },query:async q=>q.url?.includes('weisas-admin')?[merchant]:tabs,
      sendMessage:async(tab,m,target)=>{
        assert.equal(tab,desk.tab.id);
        assert.equal(target.frameId,0);
        assert.equal(m.kind,'bape-availability');
        return new Promise(resolve=>deskListener(m,{id},reply=>resolve(structuredClone(reply))));
      }},
    permissions:{request:write,remove:write,contains:async grant=>{
      assert.deepEqual(grant,{permissions:['scripting'],origins:['https://weisas-admin.baozun.com/*']});
      siteChecks++;
      if(permission===undefined)throw Error();
      return permission;
    }}};
  t.mock.method(vault,'load',async()=>structuredClone(record));
  t.mock.method(vault,'save',write);
  t.mock.method(vault,'clear',write);
  t.mock.method(globalThis,'fetch',write);
  t.after(()=>{delete globalThis.chrome;});
  await import('../extension/worker.mjs');
  const document={addEventListener:(name,fn)=>{handlers[name]=fn;}};
  const window={document,addEventListener:document.addEventListener,postMessage:(m,target)=>posted.push({m:structuredClone(m),target})};
  window.top=window;
  runInNewContext(source,{window,location:{origin},setInterval:()=>1,clearInterval(){},AbortSignal,
    chrome:{runtime:{...browser.runtime,sendMessage:m=>send(m,desk),onMessage:{addListener:fn=>{deskListener=fn;}}}},
    fetch:(url,init)=>{calls.push({url,...init});return read(url);}});
  const post=(data=request,extra={})=>handlers.message({data,source:window,origin,...extra});
  const click=(trusted=true,button=true)=>handlers.click({isTrusted:trusted,target:{
    closest:selector=>button && selector==='button[data-bape-setup]:enabled' ? {} : null}});

  await t.test('只查同源身份和 BAPE 可接单名单，网页结果不含身份和登记信息',async()=>{
    assert.deepEqual(await send(message),{state:'ready',permission:true});
    await post();
    assert.deepEqual(posted,[{target:origin,m:{type:'OPS_BAPE_SETUP_RESULT_V1',requestId:request.requestId,
      state:'ready',permission:true,merchantVerified:true}}]);
    assert.deepEqual(calls.map(c=>c.url),[meURL,listURL,meURL,listURL]);
    for(const c of calls){
      assert.deepEqual([c.method,c.credentials,c.mode,c.redirect,c.cache,c.body],
        ['GET','same-origin','same-origin','error','no-store',undefined]);
    }
  });
  await t.test('已可接单但商城错店或登录失效时阻止本机，恢复后重新核验',async()=>{
    reset();
    shop={error:'login',wrongShop:true};
    await post();
    assert.equal(posted.at(-1).m.state,'wrongShop');
    assert.ok(posted.at(-1).m.blocked);
    assert.equal(posted.at(-1).m.merchantVerified,undefined);
    shop={error:'login'};
    await post();
    assert.equal(posted.at(-1).m.state,'login');
    shop={operator:'12'};
    await post();
    assert.equal(posted.at(-1).m.merchantVerified,true);
    assert.deepEqual(mutations,[]);
  });
  await t.test('只接受固定授权页面的连接确认，已有连接不重复申请',async()=>{
    reset();
    const url=getURL('options.html')+'#bape';
    const sender={id,url,tab:{id:20,url},frameId:0};
    const connect={kind:'bape-connect'};
    for(const invalid of [desk,popup,{...sender,frameId:1},{...sender,url:getURL('options.html')}]){
      await assert.rejects(send(connect,invalid));
    }
    await assert.rejects(send({...connect,action:'resume'},sender));
    assert.deepEqual(await send(connect,sender),{ok:true});
    permission=false;
    assert.deepEqual(await send(connect,sender),{ok:false});
    assert.deepEqual(mutations,[]);
  });
  await t.test('未登记仍查商城权限，单独的心跳、其他品牌和其他浏览器均不能证明就绪',async()=>{
    reset();record=null;permission=false;
    await post();
    assert.deepEqual(posted[0].m,{type:'OPS_BAPE_SETUP_RESULT_V1',requestId:request.requestId,
      state:'unregistered',permission:false});
    record=active;
    assert.deepEqual(await send(message),{state:'permission',permission:false});
    await post();
    const key=[request.requestId,binding_id,resource_id,2].join(':');
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key));
    assert.deepEqual(posted.at(-1).m,{type:'OPS_BAPE_SETUP_RESULT_V1',requestId:request.requestId,
      state:'permission',permission:false,blocked:Buffer.from(digest).toString('hex')});
    const blocked=posted.at(-1).m.blocked;
    const original=read;
    read=async url=>url===meURL?original(url):{status:500};
    await post();
    assert.equal(posted.at(-1).m.blocked,blocked,'a failed duplicate list read cannot undo a local revocation');
    me={...me,employee_id:'someone-else'};
    await post();
    assert.equal(posted.at(-1).m.blocked,undefined);
    reset();
    permission=undefined;
    assert.deepEqual(await send(message),{state:'unknown'});
    permission=true;
    for(const changes of [{binding_id:'c'.repeat(26)+'a'.repeat(6)},{resource_id:'e'.repeat(32)},
      {resource_generation:3},{expires_at:'2020-01-01T00:00:00Z'}]){
      items=[{...eligible,...changes}];
      assert.equal((await send(message)).state,'offline');
    }
    for(const rows of [[eligible,eligible],...[{client:'other'},{ready_brand_ids:['other']},
      {revoked:true},{redeemed:false},{employee_id:'someone-else'},{expires_at:'bad'}].map(change=>[{...eligible,...change}])]){
      items=rows;
      assert.equal((await send(message)).state,'unknown');
    }
    items=[];
    assert.equal((await send(message)).state,'offline');
    tabs=[];
    assert.equal((await send(message)).state,'offline');
  });
  await t.test('审批、暂停、换人、过期、版本变更及在途 BAPE 任务均不误报就绪',async()=>{
    reset();
    for(const [change,state] of [
      [{mode:'approving'},'approval'],[{mode:'approving',redeemPending:true},'unknown'],
      [{mode:'paused'},'paused'],[{mode:'pauseUnconfirmed'},'pauseUnconfirmed'],[{mode:'revoking'},'revoking'],
      [{mode:'denied'},'denied'],[{bapeDenied:true},'denied'],[{version:'old'},'upgrade'],
      [{binding:{...device,employee_id:'other'}},'switched'],
      [{binding:{...device,expires_at:'2020-01-01T00:00:00Z'}},'expired'],
      [{bapeJob:{task_id:'existing'}},'busy'],[{bapeJob:{phase:'poll'}},'unknown'],
      [{job:{task_id:'rapido'},rapidoDenied:true},'ready']
    ]){
      record={...active,...change};
      assert.deepEqual(await send(message),{state,permission:true});
    }
  });
  await t.test('未登录、拒绝和读取异常均不放行，网页无权获知未登录者的本机设置',async()=>{
    reset();record=null;
    read=async()=>({status:401});
    await post();
    assert.deepEqual(posted[0].m,{type:'OPS_BAPE_SETUP_RESULT_V1',requestId:request.requestId,state:'offline'});
    assert.equal(siteChecks,0);
    await click();
    assert.equal(options.length,0);
    reset();
    for(const [status,state] of [[403,'denied'],[401,'offline'],[500,'unknown']]){
      read=async url=>url===meURL?{status:200,json:async()=>me}:{status};
      assert.equal((await send(message)).state,state);
    }
    record=null;
    read=async url=>url===meURL?{status:200,json:async()=>me}:{status:403};
    assert.equal((await send(message)).state,'denied');
  });
  for(const [scenario,patch,status,want] of [
    ['解除登记的结果未确认',{mode:'revoking'},200,'revoking'],
    ['设备登记已拒绝',{mode:'denied'},200,'denied'],
    ['停收尚待确认',{mode:'pauseUnconfirmed'},200,'pauseUnconfirmed'],
    ['复核接单名单被拒绝',{},403,'denied'],
    ['复核名单已移除本机',{},200,'offline']
  ]){
    await t.test(scenario+'时排除名单上残留的本机，不暴露登记号',async()=>{
      reset();
      record={...active,...patch};
      if(status===403)read=async url=>url===meURL?{status:200,json:async()=>me}:{status};
      if(want==='offline')items=[];
      await post();
      const result=posted.at(-1).m;
      const raw=[request.requestId,binding_id,resource_id,device.resource_generation].join(':');
      const tag=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(raw));
      assert.equal(result.blocked,Buffer.from(tag).toString('hex'));
      assert.equal(result.state,want);
      me={...me,employee_id:'other'};
      await post();
      assert.equal(posted.at(-1).m.blocked,undefined);
    });
  }
  await t.test('安装前打开的标签页无法回应时弹窗改查已加载插件的页面，已有回应时不跨页',async()=>{
    reset();
    const original=browser.tabs.sendMessage,probes=[];
    tabs=[{id:9,active:false},{id:8,active:true},{id:10,discarded:true}];
    let reply;
    browser.tabs.sendMessage=async(tab,m,target)=>{
      probes.push(tab);
      if(tab===8){
        if(reply)return reply;
        throw Error('no receiving end');
      }
      return original(desk.tab.id,m,target);
    };
    try{
      assert.equal((await send(message)).state,'ready');
      assert.deepEqual(probes,[8,9]);
      for(const outcome of [{failure:'offline'},{person,failure:'denied'},{person:'other',items:[]}]){
        probes.length=0;
        reply=outcome;
        assert.notEqual((await send(message)).state,'ready');
        assert.deepEqual(probes,[8]);
      }
      probes.length=0;
      reply=undefined;
      const current={...desk,tab:{id:8,active:true}};
      assert.equal((await send({...message,requestId:request.requestId},current)).state,'unknown');
      assert.deepEqual(probes,[8]);
    }finally{browser.tabs.sendMessage=original;}
  });
  await t.test('必须是本人在可信顶层页面点击指定按钮，只能打开固定选项页',async()=>{
    reset();
    for(const override of [{id:'other'},{origin:'https://example.invalid'},{frameId:1},{tab:{id:7,pendingUrl:origin}}]){
      for(const m of [message,{kind:'bape-options'}])await assert.rejects(send(m,{...desk,...override}));
    }
    for(const m of [{kind:'bape-options',url:origin},{...message,action:'resume'},{action:'connect'}]){
      await assert.rejects(send(m,desk));
    }
    await assert.rejects(send(message,{id,url:getURL('options.html')}));
    await post(request,{origin:origin+'.invalid'});
    await post(request,{source:{}});
    await post({...request,requestId:'bad'});
    await post({...request,url:origin});
    await post({...request,type:'bape-options'});
    await click(false);await click(true,false);
    assert.equal(calls.length,0);
    assert.equal(options.length,0);
    await click();
    assert.deepEqual(options,[{url:getURL('options.html')+'#bape'}]);
    assert.deepEqual(calls.map(c=>c.url),[meURL]);
  });
  await t.test('原使用人返回后按停收进度给出下一步，不会恢复接单或丢失原登记',async()=>{
    reset();
    record={...active,switched:true,mode:'pauseUnconfirmed'};
    assert.equal((await send(message)).state,'switched');
    await send({kind:'desk-owner',employee_id:person},desk);
    assert.equal((await send(message)).state,'pauseUnconfirmed');
    record={...record,mode:'paused'};
    assert.equal((await send(message)).state,'paused');
    assert.deepEqual(mutations,[]);
  });
  await t.test('页面离开后丢弃迟到的诊断和打开选项请求',async()=>{
    reset();
    const pending=Promise.withResolvers();
    const original=read;
    read=async url=>{await pending.promise;return original(url);};
    const result=post(),opening=click();
    handlers.pagehide();
    pending.resolve();
    await Promise.all([result,opening]);
    assert.equal(posted.length,0);
    assert.equal(options.length,1);
    assert.deepEqual(mutations,[]);
  });
});

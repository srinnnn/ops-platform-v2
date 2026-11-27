import {pathToFileURL} from 'node:url';
import {readFileSync} from 'node:fs';
import {createInterface} from 'node:readline/promises';
const [settingsFile]=process.argv.slice(2),cfg=JSON.parse(readFileSync(settingsFile,'utf8'));
const {chromium}=await import(pathToFileURL(cfg.playwright));
const input=createInterface({input:process.stdin,output:process.stderr});
const report=value=>console.log(JSON.stringify(value));
const sync=async(stage,data={})=>{report({stage,...data});await input.question(stage);};
const launch=()=>chromium.launchPersistentContext(cfg.profile,{executablePath:cfg.browser,headless:true,args:['--disable-extensions-except='+cfg.extension,'--load-extension='+cfg.extension]});
let context=await launch();
async function pageFor(task=true){
  const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker',{timeout:20000});
  const id=new URL(worker.url()).host,page=await context.newPage();
  page.on('console',message=>{if(message.type()==='error')console.error('page: '+message.text());});
  page.on('pageerror',error=>console.error('pageerror: '+error.message));
  if(cfg.tool==='rituals'){
    await context.route('https://weisas-admin.baozun.com/**',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html><body>ISOLATED SYNTHETIC PAGE</body></html>'}));
    const session=await context.newCDPSession(page);const worlds=[];
    session.on('Runtime.executionContextCreated',e=>worlds.push(e.context));await session.send('Runtime.enable');
    await page.goto('https://weisas-admin.baozun.com/newframe/'+(task?'?p4_task='+cfg.task:'')+'#/commodity/commoditylibrary');
    await page.bringToFront();
    await page.waitForFunction(()=>!!document.querySelector('#rituals-price-audit-widget')||document.readyState==='complete');
    // Wait for the real content-script world, not the page's main world.
    let world;
    for(let i=0;i<100&&!world;i++){
      world=worlds.find(w=>w.origin==='chrome-extension://'+id||w.name===id);
      if(!world)await new Promise(r=>setTimeout(r,50));
    }
    if(!world)throw Error('CONTENT_SCRIPT_WORLD_NOT_FOUND '+JSON.stringify(worlds));
    return {page,send:async message=>{
      const evaluate=async expression=>{
        const reply=await session.send('Runtime.evaluate',{contextId:world.id,expression,returnByValue:true,timeout:3000});
        if(reply.exceptionDetails)throw Error(JSON.stringify(reply.exceptionDetails));
        return reply.result.value;
      };
      await evaluate(`(() => {
        globalThis.p4TestReply = null;
        chrome.runtime.sendMessage(${JSON.stringify(message)}, reply => {
          globalThis.p4TestReply = reply ?? {ok:false,error:chrome.runtime.lastError?.message ?? 'NO_REPLY'};
        });
      })()`);
      const deadline=Date.now()+18000;
      while(Date.now()<deadline){
        const reply=await evaluate('globalThis.p4TestReply');
        if(reply!==null)return reply;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      throw Error('RITUALS_EXTENSION_REPLY_TIMEOUT '+message.type);
    }};
  }
  const entry=cfg.tool==='rapido'?(cfg.mode==='post'?'review-page.html':'price-page.html'):'app.html';
  const params=new URLSearchParams(cfg.mode==='post'?{task:'4'}:{});
  if(task)params.set('p4_task',cfg.task);
  await page.goto(`chrome-extension://${id}/${entry}?${params}`);
  await page.bringToFront();
  return {page};
}
async function nativeFromExtension(page,message){
  let target=page;
  if(cfg.tool==='rituals'){
    const worker=context.serviceWorkers()[0];
    if(!worker)throw Error('EXTENSION_WORKER_NOT_AVAILABLE');
    target=await context.newPage();
    await target.goto(`chrome-extension://${new URL(worker.url()).host}/panel.html`);
  }
  return target.evaluate(message=>Promise.race([
    new Promise(resolve=>chrome.runtime.sendNativeMessage('com.ops.p4.agent',message,resolve)),
    new Promise((_,reject)=>setTimeout(()=>reject(Error('NATIVE_TEST_TIMEOUT')),15000))]),message);
}
try{
  let {page,send}=await pageFor();
  if(cfg.mode==='restart'){
    const initial=cfg.tool==='rituals'?await send({type:'RITUALS_P4_BIND'}):await page.evaluate(tid=>new Promise(resolve=>chrome.runtime.sendNativeMessage('com.ops.p4.agent',{op:'context',task_id:tid},reply=>resolve(reply))),cfg.task);
    await sync('bound',{reply:initial});
    console.error('closing first context');await context.close();console.error('launching restart');context=await launch();({page,send}=await pageFor(false));console.error('restart page ready');
    let result;
    if(cfg.tool==='rituals')result=await send({type:'RITUALS_P4_BIND'});
    else result=await page.evaluate(async tool=>{try{
      const m=await import('./p4-link.js');return {ok:true,binding:await m.bindP4(tool,{},{} )};
    }catch(e){return {ok:false,error:e.message};}},cfg.tool);
    report({stage:'restarted',reply:result});
    const recovered=await nativeFromExtension(page,{op:'context',task_id:cfg.task});
    report({stage:'restart_context',reply:recovered});
  }else{
    await sync('ready');
    let result;
    if(cfg.tool==='rituals')result=await send({type:'RITUALS_NATIVE_REQUEST',op:'inspect_batch',payload:cfg.payload});
    else if(cfg.tool==='rapido'){
      for(const [role,content] of Object.entries(cfg.files)){
        await page.locator('#'+role).setInputFiles({name:role+'.xlsx',
          mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',buffer:Buffer.from(content,'base64')});
      }
      const button=cfg.mode==='post'?'#run-backend':'#run';
      if(cfg.mode==='post')await page.locator('#confirm').check();
      await page.locator(button).click();
      await page.waitForFunction(sel=>!/正在读取/.test(document.querySelector('#status').textContent)&&!document.querySelector(sel).disabled,
        button,{timeout:25000});
      const status=await page.locator('#status').innerText();
      result={ok:status.startsWith('复核完成'),status};
    }else result=await page.evaluate(async files=>{
      try{
        const inputs=Object.fromEntries(Object.entries(files).map(([role,b64])=>[role,new File([Uint8Array.from(atob(b64),c=>c.charCodeAt(0))],role+'.xlsx')]));
        const {Task}=await import('./storage.js'),{callEngine}=await import('./engine-client.js');
        const task=await Task.create('legacy','SYNTHETIC',inputs,{confirmed:true});await task.confirmP4();
        const result=await callEngine({operation:'review',module:'legacy',options:{confirmed:true}},inputs);
        await task.finish(result);return {ok:true,status:result.summary.status};
      }catch(e){return {ok:false,error:e.message};}
    },cfg.files);
    await sync('result',{reply:result});
    const status=await nativeFromExtension(page,{op:'binding_status',task_id:cfg.task});
    report({stage:'confirmed',reply:status});
  }
}finally{input.close();await context.close();}

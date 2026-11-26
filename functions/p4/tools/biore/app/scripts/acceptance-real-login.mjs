import {chromium} from '@playwright/test';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const root=resolve('../_research/v0514-live-debug'),ctx=JSON.parse(await readFile(resolve(root,'acceptance/context.private.json'),'utf8')),seed=JSON.parse(await readFile(resolve(root,'seed.json'),'utf8'));
const ui={Authorization:'Bearer '+ctx.ui_token};async function api(path,body,h=ui){const r=await fetch(ctx.origin+'/api/v1'+path,{method:body===undefined?'GET':'POST',headers:{...h,...(body?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)});const v=await r.json();if(!r.ok)throw Error(JSON.stringify(v));return v;}
for(const r of (await api('/workspace')).runs.filter(r=>r.status==='RUNNING'))throw Error('progress check still running');
const invite=await api('/pair/code',{scope:'merchant'}),pair=await api('/pair/redeem',{code:invite.code,installation_id:'real-login-bridge'},{Origin:'chrome-extension://'+'b'.repeat(32)}),ext={Authorization:'Bearer '+pair.token};
const p=await api('/plans',{...seed.plan,title:'真实未登录页面诊断',modules:['coupon','stock'],entries:seed.plan.entries.slice(0,1)}),r=await api('/runs',{plan_id:p.id,auto_collect:true});
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});const page=await browser.newPage(),app=await browser.newPage({viewport:{width:1440,height:1000}});
const realFetch=globalThis.fetch;
try{
 globalThis.chrome={runtime:{onMessage:{addListener(){}},onInstalled:{addListener(){}},onStartup:{addListener(){}}},alarms:{onAlarm:{addListener(){}}},action:{setBadgeText:async()=>{}},tabs:{query:async()=>[],create:async({url})=>{await page.goto(url,{waitUntil:'domcontentloaded'});return {id:999,url:page.url()};},get:async()=>({id:999,url:page.url()}),update:async()=>({id:999,url:page.url()})},scripting:{executeScript:async()=>{throw Error('not permitted on login origin');}}};
 globalThis.fetch=(input,init)=>realFetch(typeof input==='string'?input.replace('http://127.0.0.1:19112',ctx.origin):input,init);
 const worker=await import(pathToFileURL(resolve('extension/dist/worker.js')).href);await worker.runAutomatic(pair.token,'real-login-bridge');
 const status=await api('/runs/'+r.id+'/status');if(status.auto_collection!=='WAITING_LOGIN'||status.progress.received!==0)throw Error(JSON.stringify(status));
 await app.goto(ctx.origin+'/?session=real-login#token='+ctx.ui_token);await app.locator('nav').getByRole('button',{name:'执行',exact:true}).click();
 await app.getByRole('heading',{name:'等待登录卖家后台'}).waitFor();await app.screenshot({path:resolve(root,'real-login-wait.png'),fullPage:true});await page.screenshot({path:resolve(root,'real-qianniu-login.png'),fullPage:true});
 await writeFile(resolve(root,'login-verification.json'),JSON.stringify({url:page.url(),state:status.auto_collection,received:status.progress.received,scope:'实际千牛未登录跳转、构建worker经浏览器适配调用、真实后端与界面；未登录到真实卖家账号做恢复实测'},null,2));
 console.log(JSON.stringify({url:page.url(),state:status.auto_collection,received:status.progress.received}));
}finally{globalThis.fetch=realFetch;await api('/runs/'+r.id+'/stop',{});await browser.close();}

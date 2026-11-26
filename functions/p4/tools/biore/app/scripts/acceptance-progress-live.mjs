import {chromium,expect} from '@playwright/test';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=resolve('../_research/v0514-live-debug'),ctx=JSON.parse(await readFile(resolve(root,'acceptance/context.private.json'),'utf8'));
const seed=JSON.parse(await readFile(resolve(root,'seed.json'),'utf8')),base=ctx.origin+'/api/v1',ui={Authorization:'Bearer '+ctx.ui_token};
async function api(path,body,h=ui){const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{...h,...(body?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)});const v=await r.json();if(!r.ok)throw Error(path+': '+JSON.stringify(v));return v;}
for(const r of (await api('/workspace')).runs.filter(r=>r.status==='RUNNING'))await api('/runs/'+r.id+'/stop',{});
const invitation=await api('/pair/code',{scope:'merchant'}),pair=await api('/pair/redeem',{code:invitation.code,installation_id:'real-progress-bridge'},{Origin:'chrome-extension://'+'a'.repeat(32)}),ext={Authorization:'Bearer '+pair.token};
const p=await api('/plans',seed.plan),run=await api('/runs',{plan_id:p.id,auto_collect:true}),id=run.id;
await api(`/collector/${id}/heartbeat`,{version:'0.5.14',installation_id:'real-progress-bridge'},ext);
await api(`/collector/${id}/auto-state`,{state:'RUNNING'},ext);
for(const e of p.entries)for(const module of ['coupon','stock','price']){
 const hb=await api(`/collector/${id}/heartbeat`,{version:'0.5.14',installation_id:'real-progress-bridge'},ext);
 await api(`/collector/${id}/observations`,{event_id:crypto.randomUUID(),sequence:hb.sequence+1,entry_id:e.id,module,captured_at:new Date().toISOString(),source_url:'https://shell.mkt.taobao.com/coupon/getActivities',shop_name:p.shop_name,complete:false,data:{item_id:e.item_id,sku_id:e.sku_id,fixture_context:'隔离构造'.repeat(300)},error:'隔离验收构造缺口'},ext);
}
await api(`/collector/${id}/progress`,{stage:'gift',gift_progress:{phase:'matching',done:0,total:100}},ext);
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true}),page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];
page.on('pageerror',e=>errors.push(e.message));
try{
 await page.goto(ctx.origin+'/?session=progress-check#token='+ctx.ui_token);await page.locator('nav').getByRole('button',{name:'执行',exact:true}).click();
 expect(await page.locator('html').getAttribute('data-ui-version')).toBe('0.5.14');
 const batch=seed.batch,now=new Date(),ms=Date.now();
 batch.captured_at=now.toISOString();batch.seller_session.received_at=now.toISOString();
 for(const pages of [batch.pages,batch.after_pages])for(const p of pages)p.received_at=now.toISOString();
 const cn=new Date(ms+8*3600000).toISOString().replace(/[-:T]/g,'').slice(0,12);
 for(const e of batch.exports){e.created=ms;e.updated=ms;e.expires=ms+180000;e.downloaded_at=now.toISOString();e.filename=`单品买赠_${e.activity_id}_${cn}.xlsx`;}
 let done=false;const pending=api(`/collector/${id}/gift-exports`,batch,ext).finally(()=>done=true),seen=[];let captured=false;
 while(!done){const status=await api(`/runs/${id}/status`),g=status.progress.modules.find(m=>m.module==='gift');seen.push(g.received);
  if(!captured&&g.received>=15&&g.received<100){await page.screenshot({path:resolve(root,'progress-during-real-batch.png'),fullPage:true});captured=true;}
  await new Promise(resolve=>setTimeout(resolve,100));
 }
 await pending;expect(seen.some(n=>n>0&&n<100)).toBe(true);
 await expect(page.getByRole('heading',{name:'本轮已结束'})).toBeVisible({timeout:15000});
 await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow','100');
 await page.screenshot({path:resolve(root,'progress-100-before-report.png'),fullPage:true});
 await expect(page.getByRole('heading',{name:'本轮核验结果',exact:true})).toBeVisible({timeout:15000});
 await expect(page.getByText('本轮处理进度',{exact:true})).toBeVisible();
 expect(errors).toEqual([]);
 await writeFile(resolve(root,'progress-verification.json'),JSON.stringify({run_id:id,seen,errors,scope:'真实批量导入与轮询并发，构造XLSX及300项失败回执；非商家配置验收'},null,2));
 console.log(JSON.stringify({intermediate:seen.filter(n=>n>0&&n<100),errors}));
}finally{try{if((await api('/runs/'+id)).run.status==='RUNNING')await api('/runs/'+id+'/stop',{});}finally{await browser.close();}}

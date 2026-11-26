// Isolated application plus a copied evidence history. Never call merchant APIs.
import {chromium,expect} from '@playwright/test';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=resolve(process.argv[2]||'../_research/finalization-20261023');
const context=JSON.parse(await readFile(resolve(root,'context.private.json'),'utf8'));
const ui={Authorization:'Bearer '+context.ui_token};
async function api(path,body,headers=ui){
 const response=await fetch(context.origin+'/api/v1'+path,{method:body===undefined?'GET':'POST',headers:{...headers,...(body?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)});
 const value=await response.json();if(!response.ok)throw Error(path+': '+JSON.stringify(value));return value;
}
const version=(await api('/health')).version;
const plan=await api('/plans',JSON.parse(await readFile(resolve(root,'plan.private.json'),'utf8')));
const run=await api('/runs',{plan_id:plan.id,auto_collect:true});
const code=await api('/pair/code',{scope:'merchant'});
const pair=await api('/pair/redeem',{code:code.code,installation_id:'finalization-ui-check'},{Origin:'chrome-extension://'+'f'.repeat(32)});
const collector={Authorization:'Bearer '+pair.token};
const heartbeat=await api(`/collector/${run.id}/heartbeat`,{version,installation_id:'finalization-ui-check'},collector);
await api(`/collector/${run.id}/auto-state`,{state:'RUNNING'},collector);
await api(`/collector/${run.id}/observations`,{event_id:crypto.randomUUID(),sequence:heartbeat.sequence+1,entry_id:plan.entries[0].id,module:'gift',captured_at:new Date().toISOString(),source_url:'https://shell.mkt.taobao.com/unified/itemFreeGift/getActivities',shop_name:plan.shop_name,complete:false,data:{item_id:plan.entries[0].item_id,sku_id:plan.entries[0].sku_id},error:'隔离构造缺口，用于验收保存进度'},collector);
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[],samples=[];
page.on('pageerror',e=>errors.push(e.message));
try{
 await page.goto(context.origin+'/?session=finalization-check#token='+context.ui_token);
 await page.locator('nav').getByRole('button',{name:'执行',exact:true}).click();
 await expect(page.getByText('汇总中',{exact:true})).toBeVisible();
 const pending=api(`/runs/${run.id}/finish`,{});
 await expect(page.getByRole('heading',{name:'保存审计材料',exact:true})).toBeVisible({timeout:15000});
 await expect(page.getByText('保存中',{exact:true})).toBeVisible();
 await expect(page.getByText(/已保存 \d+ \/ \d+ 份证据/)).toBeVisible();
 for(let i=0;i<3;i++){
  const started=Date.now(),status=await api(`/runs/${run.id}/status`);
  samples.push({latency_ms:Date.now()-started,status:status.status,finalization:status.progress.finalization});
  if(status.status==='RUNNING')expect(status.report).toBeUndefined();
 }
 await page.screenshot({path:resolve(root,'saving-audit.png'),fullPage:true});
 await pending;
 await expect(page.getByRole('heading',{name:'已结束，有待确认项',exact:true})).toBeVisible({timeout:20000});
 await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow','100');
 expect(errors).toEqual([]);expect(samples.some(s=>s.finalization?.stage==='backup')).toBe(true);
 await writeFile(resolve(root,'ui-verification.json'),JSON.stringify({version,run_id:run.id,errors,samples,scope:'isolated copied history; one synthetic failed receipt; no merchant requests'},null,2));
 console.log(JSON.stringify({version,checks:6,errors,latencies:samples.map(s=>s.latency_ms)}));
}finally{await browser.close();}

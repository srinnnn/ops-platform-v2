import {chromium,expect} from '@playwright/test';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=resolve('../_research/recovery-gifts-20261022'),ctx=JSON.parse(await readFile(resolve(root,'context.private.json'),'utf8'));
const base=ctx.origin+'/api/v1',ui={Authorization:'Bearer '+ctx.ui_token};
async function api(path,body,h=ui){const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{...h,...(body?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)});const v=await r.json();if(!r.ok)throw Error(path+': '+JSON.stringify(v));return v;}
for(const r of (await api('/workspace')).runs.filter(r=>r.status==='RUNNING'))await api('/runs/'+r.id+'/stop',{});
const invitation=await api('/pair/code',{scope:'merchant'}),pair=await api('/pair/redeem',{code:invitation.code,installation_id:'isolated-recovery'},{Origin:'chrome-extension://'+'a'.repeat(32)}),ext={Authorization:'Bearer '+pair.token};
const p=await api('/plans',{title:'登录恢复及赠品进度隔离验收',shop_name:'碧柔官方旗舰店',phase:'隔离构造',phase_start:new Date(Date.now()-60000).toISOString(),phase_end:new Date(Date.now()+3600000).toISOString(),price_source:'seller_common',modules:['gift'],buyer_scene:'同一个卖家账号',confirmed:true,entries:[1,2].map(n=>({id:'row'+n,item_id:'885297524864',sku_id:'572439245631'+n,expected_gift_names:[]}))});
const run=await api('/runs',{plan_id:p.id,auto_collect:true}),id=run.id;
await api(`/collector/${id}/heartbeat`,{version:'0.5.13',installation_id:'isolated-recovery'},ext);
await api(`/collector/${id}/auto-state`,{state:'RUNNING'},ext);
await api(`/collector/${id}/progress`,{stage:'gift',gift_progress:{phase:'exporting',done:1,total:2}},ext);
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true}),page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];
page.on('pageerror',e=>errors.push(e.message));
try{
 await page.goto(ctx.origin+'/#token='+ctx.ui_token);await page.locator('nav').getByRole('button',{name:'执行',exact:true}).click();
 await expect(page.getByText('正在准备官方导出',{exact:true})).toBeVisible();await expect(page.getByText(/已下载活动导出 1 \/ 2/)).toBeVisible();
 await page.screenshot({path:resolve(root,'01-export-progress.png'),fullPage:true});
 await api(`/collector/${id}/auto-state`,{state:'WAITING_LOGIN',login_tab_id:321},ext);
 await expect(page.getByRole('heading',{name:'等待登录卖家后台'})).toBeVisible({timeout:8000});
 await expect(page.getByText('请在Chrome完成卖家后台登录',{exact:true})).toBeVisible();
 await page.screenshot({path:resolve(root,'02-login-wait.png'),fullPage:true});
 await api(`/collector/${id}/auto-state`,{state:'RUNNING'},ext);
 for(const [i,e] of p.entries.entries()){
  const hb=await api(`/collector/${id}/heartbeat`,{version:'0.5.13',installation_id:'isolated-recovery'},ext);
  await api(`/collector/${id}/observations`,{event_id:`${id}-isolated-gift-${i}`,sequence:hb.sequence+1,entry_id:e.id,module:'gift',captured_at:new Date().toISOString(),source_url:'https://shell.mkt.taobao.com/unified/itemFreeGift/getActivities',shop_name:p.shop_name,complete:false,provenance:'browser',data:{item_id:e.item_id,sku_id:e.sku_id},error:'隔离构造缺口，仅测试结束进度'},ext);
 }
 await expect(page.getByRole('heading',{name:'已结束，有待确认项'})).toBeVisible({timeout:15000});
 await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow','100');
 await expect(page.getByText('2 / 2',{exact:true})).toBeVisible();
 await page.screenshot({path:resolve(root,'03-final-progress.png'),fullPage:true});
 expect(errors).toEqual([]);
 await writeFile(resolve(root,'ui-verification.json'),JSON.stringify({checks:5,errors,run_id:id,scope:'隔离服务、构造回执，验证真实界面；不代表商家登录实测'},null,2));
 console.log(JSON.stringify({checks:5,errors}));
}finally{
 try{if((await api('/runs/'+id)).run.status==='RUNNING')await api('/runs/'+id+'/stop',{});await api('/shutdown',{});}finally{await browser.close();}
}

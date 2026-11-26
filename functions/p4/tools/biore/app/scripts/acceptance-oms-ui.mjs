// Synthetic receipts exercise the real dual-source endpoint and report UI.
import {chromium,expect} from '@playwright/test';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=resolve('../_research/oms-readonly-20261023/ui'),ctx=JSON.parse(await readFile(resolve(root,'context.private.json'),'utf8')),seed=JSON.parse(await readFile(resolve(root,'seed.private.json'),'utf8'));
const ui={Authorization:'Bearer '+ctx.ui_token};
async function api(path,body,h=ui){const r=await fetch(ctx.origin+'/api/v1'+path,{method:body===undefined?'GET':'POST',headers:{...h,...(body?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)});const v=await r.json();if(!r.ok)throw Error(path+': '+JSON.stringify(v));return v;}
const p=await api('/plans',seed.plan),r=await api('/runs',{plan_id:p.id,auto_collect:true});
const code=await api('/pair/code',{scope:'merchant'}),pair=await api('/pair/redeem',{code:code.code,installation_id:'oms-ui-fixture'},{Origin:'chrome-extension://'+'c'.repeat(32)}),ext={Authorization:'Bearer '+pair.token};
const version=(await api('/health')).version;
await api(`/collector/${r.id}/heartbeat`,{version,installation_id:'oms-ui-fixture'},ext);
await api(`/collector/${r.id}/auto-state`,{state:'WAITING_LOGIN',login_tab_id:222,login_source:'oms'},ext);
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true}),page=await browser.newPage({viewport:{width:1440,height:1100}}),errors=[];
page.on('pageerror',e=>errors.push(e.message));
try{
 await page.goto(ctx.origin+'/?session=oms-fixture#token='+ctx.ui_token);await page.locator('nav').getByRole('button',{name:'执行',exact:true}).click();
 await expect(page.getByRole('heading',{name:'等待登录OMS'})).toBeVisible();
 await page.screenshot({path:resolve(root,'oms-login-wait.png'),fullPage:true});
 await api(`/collector/${r.id}/auto-state`,{state:'RUNNING'},ext);
 const b=seed.batch,now=new Date(),ms=Date.now();b.captured_at=now.toISOString();b.seller_session.received_at=now.toISOString();
 for(const pages of [b.pages,b.after_pages,b.oms.pages,b.oms.after_pages,b.oms.details,b.oms.after_details])for(const p of pages)p.received_at=now.toISOString();
 const minute=new Date(ms+8*3600000).toISOString().replace(/[-:T]/g,'').slice(0,12);
 for(const e of b.exports){e.created=ms;e.updated=ms;e.expires=ms+180000;e.downloaded_at=now.toISOString();e.filename=`单品买赠_${e.activity_id}_${minute}.xlsx`;}
 await api(`/collector/${r.id}/gift-exports`,b,ext);
 await expect(page.getByRole('heading',{name:'已结束，有待确认项'})).toBeVisible({timeout:20000});
 await page.getByRole('button',{name:/赠品核对 1/}).click();
 await expect(page.getByText('千牛：通过',{exact:true})).toBeVisible();
 await expect(page.getByText('OMS：已读取 1 个候选活动',{exact:true})).toBeVisible();
 await page.getByText(/PM261020132176 · 进行中/).click();
 await expect(page.getByText(/OMS编码 BR0001/)).toBeVisible();
 await page.screenshot({path:resolve(root,'dual-gift-report.png'),fullPage:true});
 const final=(await api('/runs/'+r.id)).run.report.results[0];expect(final.status).toBe('UNKNOWN');expect(errors).toEqual([]);
 await writeFile(resolve(root,'ui-verification.json'),JSON.stringify({version,errors,run_id:r.id,scope:'隔离服务及构造双渠道证据，验证OMS等待登录、千牛通过但总体待确认及分渠道展示'},null,2));
 console.log(JSON.stringify({checks:4,errors}));
}finally{try{if((await api('/runs/'+r.id)).run.status==='RUNNING')await api('/runs/'+r.id+'/stop',{});}finally{await browser.close();}}

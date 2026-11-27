// Exercise normal shutdown of our isolated source server only, never port 19112.
import {chromium,expect} from '@playwright/test';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=process.env.BIORE_ACCEPTANCE_ROOT;if(!root)throw Error('BIORE_ACCEPTANCE_ROOT required');
const ctx=JSON.parse(await readFile(resolve(root,'context.private.json'),'utf8'));
if(new URL(ctx.origin).port!=='19116')throw Error('Shutdown acceptance only permits our isolated source server');
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const page=await browser.newPage({viewport:{width:1450,height:1000}});
const headers={Authorization:'Bearer '+ctx.ui_token};
try{
 const dashboard=await(await page.request.get(ctx.origin+'/api/v1/dashboard',{headers})).json();
 if(dashboard.runs.some(r=>r.status==='RUNNING')||dashboard.monitors.some(m=>m.state==='ACTIVE'))throw Error('Existing isolated work must finish first');
 const plan=dashboard.plans.find(p=>p.modules.length===2&&p.modules.includes('calculation')&&p.modules.includes('formula'));
 if(!plan)throw Error('Local calculation baseline plan missing');
 const response=await page.request.post(ctx.origin+'/api/v1/runs',{headers,data:{plan_id:plan.id,auto_collect:false}});expect(response.ok()).toBeTruthy();const run=await response.json();
 await page.goto(ctx.origin+'/#token='+encodeURIComponent(ctx.ui_token));
 const exit=page.getByRole('button',{name:'退出本地程序',exact:true});await exit.click();
 await expect(page.getByRole('alert')).toHaveText('仍有复查或巡检进行中，请先结束任务再退出程序');
 expect((await page.request.get(ctx.origin+'/api/v1/health')).ok()).toBeTruthy();
 expect((await page.request.post(ctx.origin+`/api/v1/runs/${run.id}/finish`,{headers,data:{}})).ok()).toBeTruthy();
 await exit.click();await expect(page.getByText('程序已退出',{exact:true})).toBeVisible();
 await expect(page.getByText('本地程序正在正常退出，可以关闭此页面。',{exact:true})).toBeVisible();
 let down=false;
 for(let i=0;i<20;i++){
  try{await page.request.get(ctx.origin+'/api/v1/health',{timeout:500});}catch{down=true;break;}
  await page.waitForTimeout(250);
 }
 expect(down).toBeTruthy();await page.screenshot({path:resolve(root,'normal-exit-ui.png'),fullPage:true});
 const result={version:'0.5.5',mode:'real isolated source HTTP server and UI; no merchant operations; old 19112 untouched',checks:['active local round blocks exit','idle UI requests normal exit','UI confirms exit and stops polling','isolated service actually stops'],source_fixture_run_id:run.id,source_port:19116};
 await writeFile(resolve(root,'normal-exit-ui-acceptance.json'),JSON.stringify(result,null,2));
 console.log(JSON.stringify({ok:true,checks:result.checks.length,isolated_service_stopped:true}));
}finally{await browser.close();}

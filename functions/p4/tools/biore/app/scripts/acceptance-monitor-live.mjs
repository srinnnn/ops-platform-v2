// Real UI and real wall-clock schedule; never advances the production clock.
import {chromium,expect} from '@playwright/test';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=process.env.BIORE_ACCEPTANCE_ROOT;if(!root)throw Error('acceptance root required');
const path=resolve(root,'packaged-context.private.json'),ctx=JSON.parse(await readFile(path,'utf8'));
const plan=JSON.parse(await readFile(resolve(root,'live-plan.json'),'utf8'));
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const page=await browser.newPage({viewport:{width:1500,height:1100}});
try{
 await page.goto(ctx.origin+'/#token='+encodeURIComponent(ctx.ui_token));
 await expect(page.getByText('本地服务已连接',{exact:true})).toBeVisible();
 await page.getByRole('button',{name:'执行',exact:true}).click();
 await page.locator('tr').filter({hasText:plan.title}).filter({has:page.getByRole('button',{name:'选用',exact:true})}).last().getByRole('button',{name:'选用',exact:true}).click();
 const end=new Date(Date.now()+17*60000);
 const local=new Date(end.getTime()+8*3600000).toISOString().slice(0,19);
 await page.getByLabel('巡检结束时间',{exact:true}).fill(local);
 const pending=page.waitForResponse(r=>r.url().endsWith('/api/v1/monitor-sessions')&&r.request().method()==='POST');
 await page.getByRole('button',{name:'启动持续巡检',exact:true}).click();
 const response=await pending;if(!response.ok())throw Error(await response.text());
 const monitor=await response.json();ctx.monitor_id=monitor.id;await writeFile(path,JSON.stringify(ctx,null,2));
 await writeFile(resolve(root,'monitor-live-start.json'),JSON.stringify({at:new Date().toISOString(),monitor,mode:'真实时钟，UI启动，单卖家；赠品仍人工导出，价格缺口预期保留'},null,2));
 await page.screenshot({path:resolve(root,'monitor-start-ui.png'),fullPage:true});
 console.log(JSON.stringify({monitor_id:monitor.id,started_at:monitor.started_at,end_at:monitor.end_at,minutes:17}));
}catch(e){await page.screenshot({path:resolve(root,'monitor-failure.png'),fullPage:true});console.error(e);process.exitCode=1;}
finally{await browser.close();}

import {chromium,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=process.env.BIORE_ACCEPTANCE_ROOT,ctx=JSON.parse(await readFile(resolve(root,'packaged-context.private.json'),'utf8'));
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
try{
 const page=await browser.newPage({viewport:{width:1550,height:1000}});
 await page.goto(ctx.origin+'/#token='+encodeURIComponent(ctx.ui_token));await expect(page.getByText('本地服务已连接',{exact:true})).toBeVisible();
 const d=await(await page.request.get(ctx.origin+'/api/v1/dashboard',{headers:{Authorization:'Bearer '+ctx.ui_token}})).json();
 const index=d.runs.findIndex(r=>r.id===ctx.representative_run_id);if(index<0)throw Error('target report absent');
 await page.getByRole('button',{name:'报告',exact:true}).click();const viewed=page.waitForResponse(r=>r.url().endsWith('/'+ctx.representative_run_id+'/view'));
 await page.getByRole('button',{name:'查看',exact:true}).nth(index).click();await viewed;
 await expect(page.locator('.result-banner')).toContainText('应检 90');await expect(page.locator('.result-banner')).toContainText('无法判断 37');
 await page.screenshot({path:resolve(root,'representative-v053-report-viewport.png')});
 console.log('90-check report and 37 gaps displayed; viewport captured');
}finally{await browser.close();}

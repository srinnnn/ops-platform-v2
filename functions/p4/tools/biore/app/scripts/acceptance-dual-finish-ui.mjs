// Real local UI and real observations from two installed, role-bound extensions.
import {chromium,expect} from '@playwright/test';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
const project=fileURLToPath(new URL('..',import.meta.url));
const root=process.env.BIORE_ACCEPTANCE_ROOT||resolve(project,'../_research/acceptance-20261021-session-isolation');
const ctx=JSON.parse(await readFile(resolve(root,'context.private.json'),'utf8'));
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const page=await browser.newPage({viewport:{width:1500,height:1100}});
try{
 await page.goto('http://127.0.0.1:19112/#token='+encodeURIComponent(ctx.ui_token));
 await expect(page.getByText('本地服务已连接',{exact:true})).toBeVisible();
 await page.getByRole('button',{name:'报告',exact:true}).click();
 await page.getByRole('button',{name:'查看',exact:true}).first().click();
 await page.getByRole('button',{name:'执行',exact:true}).click();
 await expect(page.getByText(ctx.dual_profile_run_id,{exact:true})).toBeVisible();
 await expect(page.locator('p').filter({hasText:'商家后台：CONNECTED'})).toContainText('COMPLETED');
 await expect(page.locator('p').filter({hasText:'买家页面：CONNECTED'})).toContainText('COMPLETED');
 await expect(page.locator('p').filter({hasText:'商家后台：CONNECTED'})).toContainText(ctx.packaged_version);
 await expect(page.locator('p').filter({hasText:'买家页面：CONNECTED'})).toContainText(ctx.packaged_version);
 await page.screenshot({path:resolve(root,'dual-profile-completed-ui.png'),fullPage:true});
 await page.getByRole('button',{name:'结束并计算报告',exact:true}).click();
 await expect(page.locator('.result-banner')).toContainText('应检 12 · 已核验 10 · 异常 0 · 无法判断 2');
 const pending=page.waitForEvent('download');
 await page.getByRole('button',{name:'导出完整证据包',exact:true}).click();
 await (await pending).saveAs(resolve(root,'dual-profile-live-evidence.zip'));
 await page.screenshot({path:resolve(root,'dual-profile-report-ui.png'),fullPage:true});
 await writeFile(resolve(root,'dual-profile-ui-acceptance.json'),JSON.stringify({at:new Date().toISOString(),run_id:ctx.dual_profile_run_id,mode:`真实${ctx.packaged_version} exe、两安装的${ctx.packaged_version}扩展、原始机制表与本次官方导出，无Mock`,checks:['商家与买家各自CONNECTED/COMPLETED且版本正确','真实UI结束运行','整轮12项：10通过2价格缺口','真实UI下载完整证据包']},null,2));
 console.log('DUAL_PROFILE_REAL_UI_OK: 12 expected, 10 PASS, 2 UNKNOWN, evidence downloaded');
}catch(e){await page.screenshot({path:resolve(root,'dual-profile-finish-failure.png'),fullPage:true});console.error(e);process.exitCode=1;}finally{await browser.close();}

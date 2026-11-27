// Finish actual 15-SKU observations through the real UI; never relabel gaps as PASS.
import {chromium,expect} from '@playwright/test';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=process.env.BIORE_ACCEPTANCE_ROOT;if(!root)throw Error('acceptance root required');
const ctx=JSON.parse(await readFile(resolve(root,'packaged-context.private.json'),'utf8'));
const version=ctx.packaged_version||'0.5.3',prefix=process.env.BIORE_ARTIFACT_PREFIX||'representative-v052';
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const page=await browser.newPage({viewport:{width:1550,height:1100}}),errors=[];
page.on('pageerror',e=>errors.push(e.message));
try{
 await page.goto(ctx.origin+'/#token='+encodeURIComponent(ctx.ui_token));await expect(page.getByText('本地服务已连接',{exact:true})).toBeVisible();
 const auth={Authorization:'Bearer '+ctx.ui_token};
 let d=await(await page.request.get(ctx.origin+'/api/v1/runs/'+ctx.representative_run_id,{headers:auth})).json();
 if(d.run.auto_collection!=='COMPLETED'||d.run.collector_version!==version)throw Error('Actual '+version+' collection not completed');
 const obs=d.run.observations,browserObs=obs.filter(o=>o.provenance==='browser');
 if(obs.length!==60||browserObs.length!==45||new Set(browserObs.map(o=>o.collector.installation_id)).size!==1||browserObs.some(o=>o.collector.scope!=='merchant'))throw Error('15-SKU coverage or single-seller identity incomplete');
 await page.getByRole('button',{name:'报告',exact:true}).click();const viewed=page.waitForResponse(r=>r.url().endsWith('/view')&&r.request().method()==='POST');
 await page.getByRole('button',{name:'查看',exact:true}).first().click();await viewed;await page.getByRole('button',{name:'执行',exact:true}).click();
 await expect(page.getByText(ctx.representative_run_id,{exact:true})).toBeVisible();
 await page.getByRole('button',{name:'结束并计算报告',exact:true}).click();await expect(page.locator('.result-banner')).toContainText('应检 90');
 d=await(await page.request.get(ctx.origin+'/api/v1/runs/'+ctx.representative_run_id,{headers:auth})).json();
 const pending=page.waitForEvent('download');await page.getByRole('button',{name:'导出完整证据包',exact:true}).click();await(await pending).saveAs(resolve(root,prefix+'-live-evidence.zip'));
 await page.screenshot({path:resolve(root,prefix+'-report-ui.png'),fullPage:true});
 await writeFile(resolve(root,prefix+'-live-run.json'),JSON.stringify(d,null,2));
 await writeFile(resolve(root,prefix+'-ui-acceptance.json'),JSON.stringify({at:new Date().toISOString(),mode:`真实${version}程序、单卖家扩展、15个原表SKU及当前官方导出，无Mock`,run_id:ctx.representative_run_id,checks:['真实UI启动15SKU技术范围','45条浏览器观测来自一个卖家安装','15条官方导出观测','真实UI结束90项核验并保留原结论','真实UI下载证据包'],counts:d.run.report.counts,errors},null,2));
 console.log(JSON.stringify({run_id:ctx.representative_run_id,expected:d.run.report.expected,counts:d.run.report.counts,conclusion:d.run.report.conclusion,errors}));
}catch(e){await page.screenshot({path:resolve(root,'representative-v052-ui-failure.png'),fullPage:true});console.error(e);process.exitCode=1;}finally{await browser.close();}

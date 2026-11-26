// Real UI/API; actual merchant extension and original workbook. No route mocks.
import {chromium,expect} from '@playwright/test';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=process.env.BIORE_ACCEPTANCE_ROOT;
if(!root)throw Error('BIORE_ACCEPTANCE_ROOT required');
const contextPath=resolve(root,'packaged-context.private.json');
const ctx=JSON.parse(await readFile(contextPath,'utf8'));
const planFile=process.env.BIORE_PLAN_FILE||'live-plan.json';
const plan=JSON.parse(await readFile(resolve(root,planFile),'utf8'));
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const page=await browser.newPage({viewport:{width:1500,height:1100}});
const errors=[];page.on('pageerror',e=>errors.push(e.message));
const auth={Authorization:'Bearer '+ctx.ui_token};
const version=process.env.BIORE_EXPECTED_VERSION||'0.5.1';
try{
 await page.goto(ctx.origin+'/#token='+encodeURIComponent(ctx.ui_token));
 await expect(page.getByText('本地服务已连接',{exact:true})).toBeVisible();
 await page.getByRole('button',{name:'执行',exact:true}).click();
 await expect(page.getByRole('combobox',{name:'配对角色',exact:true})).toHaveCount(0);
 await expect(page.getByLabel('商家与买家分别使用两个 Chrome 用户配置采集')).toHaveCount(0);
 if(process.argv[2]==='start'){
  const row=page.locator('tr').filter({hasText:plan.title}).filter({has:page.getByRole('button',{name:'选用',exact:true})});
  await row.last().getByRole('button',{name:'选用',exact:true}).click();
  const pending=page.waitForResponse(r=>r.url().endsWith('/api/v1/runs')&&r.request().method()==='POST');
  await page.getByRole('button',{name:'启动新一轮核验',exact:true}).click();
  const response=await pending;if(!response.ok())throw Error(await response.text());
  const run=await response.json();if(planFile==='live-plan.json')ctx.run_id=run.id;else ctx.representative_run_id=run.id;
  await writeFile(contextPath,JSON.stringify(ctx,null,2));
  await page.screenshot({path:resolve(root,'seller-start-ui.png'),fullPage:true});
  console.log(JSON.stringify({started:true,run_id:run.id,plan_id:run.plan_id,account_mode:plan.collector_mode}));
 }else{
  await page.getByRole('button',{name:'报告',exact:true}).click();
  await page.getByRole('button',{name:'查看',exact:true}).first().click();
  await page.getByRole('button',{name:'执行',exact:true}).click();
  await expect(page.getByText(ctx.run_id,{exact:true})).toBeVisible();
  const run=await (await page.request.get(ctx.origin+`/api/v1/runs/${ctx.run_id}`,{headers:auth})).json();
  if(run.run.collector_version!==version||run.run.auto_collection!=='COMPLETED')throw Error('Actual seller extension has not completed at '+version);
  const browserObservations=run.run.observations.filter(o=>o.provenance==='browser');
  if(browserObservations.length!==6||browserObservations.some(o=>o.collector?.scope!=='merchant')||new Set(browserObservations.map(o=>o.collector.installation_id)).size!==1)throw Error('Evidence did not originate from one seller installation');
  await page.getByRole('button',{name:'结束并计算报告',exact:true}).click();
  await expect(page.locator('.result-banner')).toContainText('应检 12 · 已核验 10 · 异常 0 · 无法判断 2');
  const download=page.waitForEvent('download');await page.getByRole('button',{name:'导出完整证据包',exact:true}).click();
  await (await download).saveAs(resolve(root,'seller-live-evidence.zip'));
  const input=page.locator('input[aria-label^="处理说明 "]').first();
  await input.fill('单卖家只读验收：本账号页面缺少优惠后价，保留缺口，不切换买家、不采用预估价。');
  await page.getByRole('button',{name:'追加处理记录',exact:true}).first().click();
  await expect(page.locator('.result-banner')).toContainText('无法判断 2');
  await page.getByRole('button',{name:'审计',exact:true}).click();
  await expect(page.locator('.timeline')).toContainText('RUN_FINISHED');
  await page.getByRole('button',{name:'明确确认已看到',exact:true}).first().click();
  await page.screenshot({path:resolve(root,'seller-audit-ui.png'),fullPage:true});
  const report=await (await page.request.get(ctx.origin+`/api/v1/runs/${ctx.run_id}`,{headers:auth})).json();
  await writeFile(resolve(root,'seller-live-run.json'),JSON.stringify(report,null,2));
  await writeFile(resolve(root,'seller-ui-acceptance.json'),JSON.stringify({at:new Date().toISOString(),mode:`真实${version}打包程序、单卖家扩展、原表及新鲜官方导出，无Mock`,checks:['无买家配对或双配置选择','真实UI启动单卖家计划',`全部浏览器证据来自同一merchant安装及${version}`,'真实UI结束：10通过2价格缺口','下载证据包','追加处理不覆盖原报告','打开审计时间线和明确确认提醒'],errors},null,2));
  console.log(JSON.stringify({finished:true,run_id:ctx.run_id,counts:report.run.report.counts,errors}));
 }
}catch(e){await page.screenshot({path:resolve(root,'seller-ui-failure.png'),fullPage:true});console.error(e);process.exitCode=1;}
finally{await browser.close();}

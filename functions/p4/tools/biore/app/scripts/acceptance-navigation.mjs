// Serve frontend/dist on 127.0.0.1:19130 first. All API data below is synthetic.
import {chromium,expect} from '@playwright/test';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=resolve('../_research/navigation-20261023');await mkdir(root,{recursive:true});
const version=JSON.parse(await readFile('package.json','utf8')).version;
const modules=['calculation','coupon','gift','price','stock'],at=new Date().toISOString();
const plans=Object.fromEntries(['live','old'].map(id=>[id,{id:'plan-'+id,title:id==='live'?'正在采集的新任务':'用于对照的历史批次',entries:[{id:'e',item_id:'90000000001',sku_id:'90000000002'}],modules,phase_start:at,phase_end:at}]));
const report={conclusion:'INCOMPLETE',counts:{UNKNOWN:1},results:[],gift_rule_results:[],expected:5};
let completed=false,received=1,slowOld=false,oldRequests=0,createRequests=0,workspaceRequests=0;
const statusCalls=[],downloadIds=[];
function run(id){const done=id==='old'||completed;return {id,plan_id:plans[id].id,status:done?'COMPLETED':'RUNNING',started_at:at,ended_at:done?at:null,auto_collection:done?'COMPLETED':'RUNNING',report:done?report:null,
 progress:{total:4,received:id==='old'||completed?4:received,failed:0,percent:done?100:received*25,updated_at:new Date().toISOString(),stage:'price',collection_complete:done,modules:[]}};}
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const page=await browser.newPage({viewport:{width:1600,height:1100}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
await page.route('**/api/v1/**',async route=>{
 const path=new URL(route.request().url()).pathname.replace('/api/v1','');let body={};
 if(path==='/workspace'){workspaceRequests++;body={version,identity:{},pairs:[],alerts:[],plans:Object.values(plans),runs:[run('old'),run('live')]};}
 else if(path.startsWith('/plans/'))body=Object.values(plans).find(p=>p.id===path.split('/').at(-1));
 else if(path==='/runs'){createRequests++;body={};}
 else if(path.startsWith('/runs/')){
  const [, ,id,action]=path.split('/');
  if(action==='status'){statusCalls.push(id);body=run(id);}
  else if(action==='audit')body={storage:{database:'C:/fixture/review.sqlite3',bundle:'C:/fixture/audits/'+id,summary:'C:/fixture/audits/'+id+'/audit-summary.csv'},total:0,technical_count:0,events:[]};
  else if(action==='evidence-package'){downloadIds.push(id);await route.fulfill({body:Buffer.from('504b0506000000000000000000000000000000000000','hex'),contentType:'application/zip'});return;}
  else if(action==='view')body={ok:true};
  else {if(id==='old'){oldRequests++;if(slowOld)await new Promise(r=>setTimeout(r,1000));}body={run:run(id),findings:[]};}
 }
 else throw Error('Unexpected API request: '+path);
 await route.fulfill({json:body,headers:{'X-Biore-Version':version}});
});
const nav=name=>page.locator('nav').getByRole('button',{name,exact:true}).click();
const live=page.locator('.live-progress');
try{
 await page.goto('http://127.0.0.1:19130/#token=synthetic-test');
 await expect.poll(()=>workspaceRequests).toBeGreaterThan(0);await nav('执行');
 await expect(live.getByText('已处理 1 / 4 项后台查询',{exact:true})).toBeVisible();
 slowOld=true;await nav('报告');await expect.poll(()=>oldRequests).toBe(1);await nav('执行');
 await expect(live).toBeVisible();await page.waitForTimeout(1200);
 await expect(page.getByRole('heading',{level:1,name:'完整核验',exact:true})).toBeVisible();
 slowOld=false;await nav('报告');await expect(page.locator('.report-context')).toContainText('用于对照的历史批次');
 await nav('执行');await expect(live).toBeVisible();
 received=2;await expect(live.getByText('已处理 2 / 4 项后台查询',{exact:true})).toBeVisible({timeout:6000});
 for(const tab of ['记录','提醒','准备','报告']){await nav(tab);await nav('执行');await expect(live).toBeVisible();}
 await nav('记录');await page.getByLabel('审计核验批次').selectOption('old');
 await expect(page.getByLabel('审计核验批次')).toHaveValue('old');
 const records=page.locator('.audit-browser');
 await records.getByText('审计材料保存位置与形式',{exact:true}).click();
 await expect(records.getByText('本轮整合目录：C:/fixture/audits/old',{exact:true})).toBeVisible();
 await expect(records.locator('table,input,.segmented,.pagination')).toHaveCount(0);
 await expect(records.getByRole('button',{name:'导出整合审计包',exact:true})).toBeEnabled();
 const download=page.waitForEvent('download');await records.getByRole('button',{name:'导出整合审计包',exact:true}).click();
 expect((await download).suggestedFilename()).toBe('biore-evidence-old.zip');expect(downloadIds).toEqual(['old']);
 await page.screenshot({path:resolve(root,'compact-records.png'),fullPage:true});
 await nav('执行');await expect(live).toBeVisible();
 await page.reload();await nav('执行');await expect(live.getByText('已处理 2 / 4 项后台查询',{exact:true})).toBeVisible();
 await nav('报告');await expect(page.locator('.report-context')).toContainText('用于对照的历史批次');
 completed=true;
 await expect(page.locator('.report-context')).toContainText('正在采集的新任务',{timeout:12000});
 await nav('执行');await expect(live.getByRole('heading',{name:'本轮已结束',exact:true})).toBeVisible();
 expect(createRequests).toBe(0);expect(statusCalls.filter(id=>id==='live').length).toBeGreaterThan(3);expect(errors).toEqual([]);
 await page.screenshot({path:resolve(root,'completed-execution.png'),fullPage:true});
 await writeFile(resolve(root,'ui-result.json'),JSON.stringify({passed:13,checks:['restore running task','ignore delayed historical response after leaving','historical plan isolated','execution keeps polling','four navigation round trips','audit batch isolated','reload restores active run','completion opens correct report','completed execution remains visible','no task restart or page errors','records only retain storage selector and export','selected batch storage stays correct','download targets selected batch'],errors},null,2));
 console.log('13 navigation and record regression checks passed; synthetic API only.');
}finally{await browser.close();}

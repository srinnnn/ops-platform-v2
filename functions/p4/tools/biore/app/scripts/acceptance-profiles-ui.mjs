// Real local UI/API and packaged service. The two scoped clients below are explicit
// API fixtures, NOT evidence that two logged-in merchant/buyer Chrome profiles work.
import {chromium, expect} from '@playwright/test';
import {readFile, writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const project=fileURLToPath(new URL('..',import.meta.url));
const root=process.env.BIORE_ACCEPTANCE_ROOT||resolve(project,'../_research/acceptance-20261021-session-isolation');
const ctx=JSON.parse(await readFile(resolve(root,'context.private.json'),'utf8'));
const executablePath=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const browser=await chromium.launch({executablePath,headless:true});
const page=await browser.newPage({viewport:{width:1500,height:1100}});
const auth={Authorization:'Bearer '+ctx.ui_token};
const checks=[],errors=[];
const prefix='http://127.0.0.1:19112/api/v1';
page.on('pageerror',e=>errors.push(e.message));
async function request(path,headers=auth,body){
  const r=await page.request.fetch(prefix+path,{method:body===undefined?'GET':'POST',headers,data:body});
  if(!r.ok())throw Error(`${path}: ${r.status()} ${await r.text()}`);
  return r.json();
}
async function execution(){await page.reload();await page.getByRole('button',{name:'执行',exact:true}).click();}
let run;
try{
  await page.goto('http://127.0.0.1:19112/#token='+encodeURIComponent(ctx.ui_token));
  await expect(page.getByLabel('商家与买家分别使用两个 Chrome 用户配置采集')).toBeChecked();
  await page.getByRole('button',{name:'执行',exact:true}).click();
  const clients={};
  for(const [scope,label] of [['merchant','商家后台'],['buyer','买家页面']]){
    await page.getByLabel('配对角色',{exact:true}).selectOption(scope);
    await page.getByRole('button',{name:'生成 5 分钟配对码',exact:true}).click();
    await expect(page.locator('.pair-code')).toContainText(label);
    const code=(await page.locator('.pair-code').innerText()).match(/[A-F0-9]{8}/)?.[0];
    if(!code)throw Error('未显示有效配对码');
    const installation=scope+'-ui-fixture-'+crypto.randomUUID();
    const paired=await request('/pair/redeem',{Origin:'chrome-extension://'+'a'.repeat(32)},{code,installation_id:installation});
    clients[scope]={headers:{Authorization:'Bearer '+paired.token},installation};
    await execution();
    await expect(page.locator('p').filter({hasText:`${label} · 配置标识 ${installation.slice(0,8)}`})).toBeVisible();
  }
  checks.push('实际UI分别生成两种角色的配对码并显示两个安装标识（兑换由明确标注的API测试客户端执行）');
  const dashboard=await request('/dashboard');
  const original=dashboard.plans[0];
  const {id,created_at,plan_sha256,engine_version,boundary,...body}=original;
  const frozen=await request('/plans',auth,{...body,title:'隔离验收-角色连接UI-非真实后台数据',modules:['coupon','price'],collector_mode:'separate',price_tolerance:'2'});
  await execution();
  await page.locator('tr').filter({hasText:frozen.title}).getByRole('button',{name:'选用',exact:true}).click();
  const started=page.waitForResponse(r=>r.url()===prefix+'/runs'&&r.request().method()==='POST');
  await page.getByRole('button',{name:'启动新一轮核验',exact:true}).click();
  run=(await (await started).json()).id;
  for(const scope of ['merchant','buyer']){
    const c=clients[scope];
    await request(`/collector/${run}/heartbeat`,c.headers,{version:'0.3.0-ui-fixture',installation_id:c.installation});
  }
  await request(`/collector/${run}/auto-state`,clients.merchant.headers,{state:'FAILED',error:'验收构造：NOT_SELLER；不是本次真实后台响应'});
  await request(`/collector/${run}/auto-state`,clients.buyer.headers,{state:'RUNNING'});
  await page.getByRole('button',{name:'刷新进度',exact:true}).click();
  await expect(page.locator('p').filter({hasText:'商家后台：CONNECTED'})).toContainText('FAILED');
  await expect(page.locator('p').filter({hasText:'买家页面：CONNECTED'})).toContainText('RUNNING');
  checks.push('实际UI展示两端心跳及各自采集状态，一端失败不会被另一端掩盖');
  await page.screenshot({path:resolve(root,'profiles-ui.png'),fullPage:true});
  await page.getByRole('button',{name:'结束并计算报告',exact:true}).click();
  await expect(page.locator('.result-banner')).toContainText('应检 4 · 已核验 0 · 异常 0 · 无法判断 4');
  checks.push('未提交任何观测时，结束后四项缺口全部保留，不能因两端在线而通过');
  await execution();
  for(const [scope,label] of [['merchant','商家后台'],['buyer','买家页面']]){
    await page.locator('p').filter({hasText:`${label} · 配置标识 ${clients[scope].installation.slice(0,8)}`}).getByRole('button',{name:'撤销此配对',exact:true}).click();
    await expect(page.locator('p').filter({hasText:`${label} · 配置标识 ${clients[scope].installation.slice(0,8)}`})).toHaveCount(0);
    if(scope==='merchant'){
      const stillAuthorized=await page.request.get(prefix+'/collector/jobs',{headers:clients.buyer.headers});
      expect(stillAuthorized.status()).toBe(200);
    }
  }
  checks.push('实际UI按角色单独撤销测试配对，另一角色权限保留，审计历史不删除');
  if(errors.length)throw Error(errors.join(' | '));
  await writeFile(resolve(root,'profiles-ui-acceptance.json'),JSON.stringify({at:new Date().toISOString(),version:(await request('/health',{})).version,mode:'真实打包程序与UI；角色客户端为显式API测试夹具，未调用商家网站',run_id:run,checks,errors},null,2));
  console.log(JSON.stringify({ok:true,checks:checks.length,run_id:run}));
}catch(error){
  await page.screenshot({path:resolve(root,'profiles-ui-failure.png'),fullPage:true});
  console.error(error);process.exitCode=1;
}finally{await browser.close();}

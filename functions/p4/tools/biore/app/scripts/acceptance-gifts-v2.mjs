// Requires the isolated fixture server. Never targets a merchant endpoint.
import {chromium,expect} from '@playwright/test';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=resolve('../_research/gift-rules-v2-20261023');
const context=JSON.parse(await readFile(resolve(root,'context.private.json'),'utf8'));
const ui={Authorization:'Bearer '+context.ui_token};
async function api(path,body,headers=ui){const r=await fetch(context.origin+'/api/v1'+path,{method:body===undefined?'GET':'POST',headers:{...headers,...(body?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)});const v=await r.json();if(!r.ok)throw Error(path+': '+JSON.stringify(v));return v;}
const version=(await api('/health')).version;
const invitation=await api('/pair/code',{scope:'merchant'});
const paired=await api('/pair/redeem',{code:invitation.code,installation_id:'gift-v2-ui-regression'},{Origin:'chrome-extension://'+'d'.repeat(32)});
await api('/collector/status?version='+version,undefined,{Authorization:'Bearer '+paired.token});
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const page=await browser.newPage({viewport:{width:1600,height:1100}}),errors=[];
page.on('pageerror',e=>errors.push(e.message));
try{
 await page.goto(context.origin+'/?session=gift-v2#token='+context.ui_token);
 await expect(page.getByText('助手已连接',{exact:true})).toBeVisible();
 await page.getByLabel('上传本期机制表').setInputFiles(resolve('../碧柔机制- 10&11月最终版.xlsx'));
 await page.getByRole('button',{name:'校验并读取商品',exact:true}).click();
 await expect(page.getByRole('heading',{name:'本次核查 100 条记录'})).toBeVisible();
 await expect(page.getByText('58 个不同商品 · 100 条核查记录 · 87 条有SKU · 13 条缺SKU',{exact:true})).toBeVisible();
 await expect(page.getByRole('heading',{name:'本期订单加赠标准（与商品固定赠品分开核对）'})).toBeVisible();
 await expect(page.getByText(/读取到 \d+ 条。这里核对后台条件配置/)).toBeVisible();
 const exclusion=page.getByLabel('我已核对，这些行不属于本次需核查的商品');
 if(await exclusion.count())await exclusion.check();
 await page.getByLabel('确认本次商品清单和规则').check();
 await page.getByRole('button',{name:'确认清单，进入核验',exact:true}).click();
 await expect(page.getByRole('button',{name:'一键开始五项完整核验'})).toBeVisible();
 const plans=(await api('/workspace')).plans,latest=plans[0];
 const saved=await api('/plans/'+latest.id);expect(saved.gift_channel_mode).toBe('rules_separate_v2');
 expect(saved.entries).toHaveLength(100);expect(saved.gift_rule_standards.length).toBeGreaterThan(0);
 await page.getByRole('button',{name:'一键开始五项完整核验'}).click();
 const run=(await api('/workspace')).runs.find(r=>r.status==='RUNNING');
 await api('/test-fixture/fill-run',{run_id:run.id});
 await expect(page.getByRole('heading',{name:'已结束，有待确认项'}).or(page.getByRole('heading',{name:'本轮核验结果',exact:true}))).toBeVisible({timeout:30000});
 await page.getByRole('button',{name:/赠品核对 100/}).click();
 await expect(page.getByText('商品固定赠品核对概况',{exact:true})).toBeVisible();
 await expect(page.getByText(/与表里一致 54 条 · 本期未找到 32 条 · 需核对规格 1 条 · 表里缺规格编号 13 条/)).toBeVisible();
 await expect(page.getByRole('heading',{name:'订单加赠规则（单独核对）'})).toBeVisible();
 await expect(page.getByText(/表里满99元才送，后台设置满109元才送/).first()).toBeVisible();
 await page.screenshot({path:resolve(root,'fixed-and-order-report.png'),fullPage:true});
 const report=(await api('/runs/'+run.id)).run.report;
 expect(report.gift_fixed_diagnostics.FIXED_MATCHED).toBe(54);
 expect(errors).toEqual([]);
 await writeFile(resolve(root,'ui-verification.json'),JSON.stringify({version,checks:8,errors,run_id:run.id,scope:'real workbook; copied historical gift configuration and synthetic receipts; no merchant requests',fixed:report.gift_fixed_diagnostics,order_counts:report.gift_rule_counts},null,2));
 console.log(JSON.stringify({version,checks:8,errors,fixed:report.gift_fixed_diagnostics}));
}finally{await browser.close();}

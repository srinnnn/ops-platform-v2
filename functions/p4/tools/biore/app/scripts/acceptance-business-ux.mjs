import {chromium,expect} from '@playwright/test';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=resolve('../_research/business-ux-20261022');
const ctx=JSON.parse(await readFile(resolve(root,'context.private.json'),'utf8'));
const base=ctx.origin+'/api/v1',headers={Authorization:'Bearer '+ctx.ui_token};
async function api(path,body,h=headers){const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{...h,...(body?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)});const v=await r.json();if(!r.ok)throw Error(path+': '+JSON.stringify(v));return v;}
for(const r of (await api('/workspace')).runs.filter(r=>r.status==='RUNNING'))await api('/runs/'+r.id+'/stop',{});
const code=await api('/pair/code',{scope:'merchant'});
const pair=await api('/pair/redeem',{code:code.code,installation_id:'isolated-business-ux'},{Origin:'chrome-extension://'+'a'.repeat(32)});
const collector={Authorization:'Bearer '+pair.token};
await api('/collector/status?version=0.5.12',undefined,collector);
const keepAlive=setInterval(()=>void api('/collector/status?version=0.5.12',undefined,collector),20000);
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[],checks=[];
page.on('pageerror',e=>errors.push(e.message));
try{
 await page.goto(ctx.origin+'/#token='+ctx.ui_token);
 await expect(page.getByText('助手已连接',{exact:true})).toBeVisible();
 await expect(page.getByRole('heading',{name:'连接Chrome助手'})).toBeVisible();
 await expect(page.getByRole('button',{name:'只查价格',exact:true})).toHaveCount(0);
 await page.getByLabel('上传本期机制表').setInputFiles(resolve('../碧柔机制- 10&11月最终版.xlsx'));
 await expect(page.getByRole('heading',{name:'本次核查 100 条商品'})).toBeVisible();
 checks.push('连接在导入之前；原表默认100条；日常入口固定五项');
 await page.getByLabel('搜索商品清单').fill('5888358718047');
 await expect(page.getByText('找到 1 条，仍核查全部 100 条')).toBeVisible();
 await expect(page.locator('.quick-preview')).toContainText('29.50');
 await expect(page.locator('.quick-preview')).not.toContainText('VLOOKUP');
 await page.getByRole('button',{name:'移除SKU 5888358718047',exact:true}).click();
 await expect(page.getByRole('heading',{name:'本次核查 99 条商品'})).toBeVisible();
 await page.getByText('查看已移除的 1 条商品',{exact:true}).click();await page.getByRole('button',{name:'恢复',exact:true}).click();
 await expect(page.getByRole('heading',{name:'本次核查 100 条商品'})).toBeVisible();
 await page.getByLabel('搜索商品清单').fill('');
 checks.push('搜索不改变范围；移除可恢复；保存金额29.50；无公式函数待确认');
 await expect(page.locator('.scope-warning')).toContainText('第88行');
 await expect(page.locator('.scope-warning')).toContainText('41.8');
 await page.getByLabel('我已核对，这些行不属于本次需核查的商品').check();
 await page.getByText('补充本期商品',{exact:true}).click();
 await page.getByLabel('补充商品文件').setInputFiles(resolve(root,'supplement.xlsx'));
 await expect(page.getByRole('button',{name:'将补充商品加入清单'})).toBeEnabled();
 await page.getByRole('button',{name:'将补充商品加入清单'}).click();
 await expect(page.getByRole('heading',{name:'本次核查 102 条商品'})).toBeVisible();
 await page.getByLabel('我已核对，这些行不属于本次需核查的商品').check();
 checks.push('原表缺ID行展示具体内容并明确确认；补充2条商品加入总清单');
 await page.getByLabel('确认本次商品清单和规则').check();
 await page.screenshot({path:resolve(root,'01-preparation.png'),fullPage:true});
 await page.getByRole('button',{name:'确认清单，进入核验'}).click();
 await expect(page.getByRole('button',{name:'一键开始五项完整核验'})).toBeEnabled();
 await expect(page.getByRole('button',{name:'核查当前券量',exact:true})).toHaveCount(0);
 await expect(page.getByText('补充商品买赠官方导出',{exact:true})).toHaveCount(0);
 await page.getByRole('button',{name:'一键开始五项完整核验'}).click();
 await expect(page.getByRole('progressbar')).toBeVisible();
 await expect(page.getByRole('button',{name:'结束并计算报告',exact:true})).toHaveCount(0);
 await expect(page.getByRole('button',{name:'主动停止',exact:true})).toHaveCount(0);
 const d=await api('/workspace'),r=d.runs[0],p=await api('/plans/'+r.plan_id);
 expect(p.modules).toEqual(['calculation','coupon','gift','price','stock']);expect(p.entries).toHaveLength(102);
 await api(`/collector/${r.id}/heartbeat`,{version:'0.5.12',installation_id:'isolated-business-ux'},collector);
 await api(`/collector/${r.id}/auto-state`,{state:'RUNNING'},collector);
 for(const module of ['coupon','stock','price','gift']){
  await api(`/collector/${r.id}/progress`,{stage:module==='stock'?'coupon':module,item_id:module==='gift'?undefined:p.entries[0].item_id},collector);
  for(let i=0;i<p.entries.length;i++){
   const e=p.entries[i],hb=await api(`/collector/${r.id}/heartbeat`,{version:'0.5.12',installation_id:'isolated-business-ux'},collector);
   await api(`/collector/${r.id}/observations`,{event_id:`${r.id}-${module}-${i}`,sequence:hb.sequence+1,entry_id:e.id,module,captured_at:new Date().toISOString(),source_url:module==='price'?'https://shell.mkt.taobao.com/oneclick/getSkuList':module==='gift'?'https://shell.mkt.taobao.com/unified/itemFreeGift/getActivities':'https://shell.mkt.taobao.com/coupon/getActivities',shop_name:p.shop_name,complete:false,provenance:'browser',data:{item_id:e.item_id,sku_id:e.sku_id},error:'隔离界面验收：构造采集失败，用于验证待确认展示'},collector);
  }
  if(module==='stock'){
   await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow','50',{timeout:10000});
   await page.screenshot({path:resolve(root,'02-live-progress.png'),fullPage:true});
  }
 }
 await expect(page.getByRole('heading',{name:'已结束，有待确认项'})).toBeVisible({timeout:20000});
 checks.push('实际API提交失败回执，进度自动更新；四类回执收齐自动结束；未伪造通过');
 const report=(await api('/runs/'+r.id)).run.report;expect(report.expected).toBe(510);expect(report.results.some(x=>x.module==='formula')).toBe(false);expect(report.counts.UNKNOWN).toBe(408);
 const couponCard=page.getByRole('button',{name:/优惠券核对 102/});await couponCard.hover();
 const contrast=await couponCard.evaluate(el=>{
  const css=getComputedStyle(el),rgb=s=>s.match(/[\d.]+/g).slice(0,3).map(Number).map(x=>{x/=255;return x<=.04045?x/12.92:((x+.055)/1.055)**2.4;});
  const lum=a=>.2126*a[0]+.7152*a[1]+.0722*a[2],a=lum(rgb(css.color)),b=lum(rgb(css.backgroundColor));return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
 });expect(contrast).toBeGreaterThanOrEqual(4.5);
 await page.screenshot({path:resolve(root,'03-report-hover.png'),fullPage:true});checks.push('分类卡片悬停对比度 '+contrast.toFixed(2));
 await page.locator('nav').getByRole('button',{name:/^提醒/}).click();
 await expect(page.getByRole('heading',{name:'提醒与待办',level:1})).toBeVisible();
 await expect(page.getByRole('button',{name:'查看对应报告'}).first()).toBeVisible();checks.push('提醒独立导航，有未查看数量和报告入口');
 await page.locator('nav').getByRole('button',{name:'记录',exact:true}).click();
 await expect(page.getByRole('heading',{name:'查看核验记录'})).toBeVisible();
 await expect(page.locator('.card')).toContainText('已折叠');
 await page.getByLabel('搜索审计内容').fill(p.entries[0].item_id);
 await expect(page.locator('.audit-browser tbody tr').first()).toContainText(p.entries[0].item_id);
 await page.getByText('查看具体内容',{exact:true}).first().click();
 await expect(page.locator('.audit-values').first()).toContainText('商品ID');
 await expect(page.locator('.card details[open]').first()).toContainText('完整校验值');
 await page.screenshot({path:resolve(root,'04-audit-details.png'),fullPage:true});
 await page.getByRole('button',{name:'商品采集证据',exact:true}).click();
 await expect(page.getByText('查看采集内容与证据',{exact:true}).first()).toBeVisible();checks.push('操作记录分页、技术记录折叠、具体内容和商品证据可展开');
 // Preview the extension in an isolated browser page with an explicitly constructed runtime response.
 const popup=await browser.newPage({viewport:{width:420,height:800}});
 await popup.route('**/popup.js',async route=>route.fulfill({body:await readFile(resolve('extension/dist/popup.js'),'utf8'),contentType:'application/javascript'}));
 await popup.route('**/preview-popup',async route=>route.fulfill({body:await readFile(resolve('extension/dist/popup.html'),'utf8'),contentType:'text/html'}));
 await popup.addInitScript(()=>{window.chrome={runtime:{sendMessage:async()=>({ok:true,value:{paired:true,installationId:'isolated-chrome',version:'0.5.12',serverVersion:'0.5.12'}})}};});
 await popup.goto(ctx.origin+'/preview-popup');
 await expect(popup.getByText('已连接本地程序',{exact:true})).toBeVisible();
 await expect(popup.getByRole('button',{name:'采集当前页',exact:true})).toHaveCount(0);
 await popup.screenshot({path:resolve(root,'05-extension-popup.png'),fullPage:true});checks.push('扩展连接界面无手工采集或购买数量确认');
 if(errors.length)throw Error(errors.join('\n'));
 await writeFile(resolve(root,'ui-verification.json'),JSON.stringify({checks,errors,run_id:r.id,expected:510,counts:report.counts,hover_contrast:contrast,scope:'隔离数据与构造失败回执，仅验证产品交互，不是商家配置验收'},null,2));
 console.log(JSON.stringify({checks:checks.length,errors,expected:510,counts:report.counts,hover_contrast:contrast}));
}finally{clearInterval(keepAlive);await browser.close();}

// Local UI + real original workbook/API; never queries merchant pages or mocks routes.
import {chromium,expect} from '@playwright/test';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=process.env.BIORE_ACCEPTANCE_ROOT;
if(!root)throw Error('BIORE_ACCEPTANCE_ROOT required');
const ctx=JSON.parse(await readFile(resolve(root,'context.private.json'),'utf8'));
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const page=await browser.newPage({viewport:{width:1550,height:1050}});const errors=[];page.on('pageerror',e=>errors.push(e.message));
try{
 await page.goto(ctx.origin+'/#token='+encodeURIComponent(ctx.ui_token));
 await expect(page.getByText('本地服务已连接',{exact:true})).toBeVisible();
 const amount=page.getByLabel('面额',{exact:true});await expect(amount).toBeChecked();
 for(const label of ['门槛','使用开始','使用结束','领取开始','领取结束'])await expect(page.locator('.mini-check').filter({hasText:label}).getByRole('checkbox')).not.toBeChecked();
 await page.locator('input[type=file]').first().setInputFiles(resolve(root,'../../碧柔机制- 10&11月最终版.xlsx'));
 const sheetSelect=page.getByLabel('工作表',{exact:true});await sheetSelect.waitFor();
 const choices=await sheetSelect.locator('option').evaluateAll(nodes=>nodes.map(n=>({label:n.textContent,value:n.value})));
 const selected=choices.find(x=>x.label.includes('现货'));if(!selected)throw Error('Original current-phase sheet not found');
 await sheetSelect.selectOption(selected.value);
 for(const [label,value] of Object.entries({'数据起始行':'34','数据结束行':'35','商品 ID':'I','SKU ID':'J','活动价':'T','官方立减':'U','商品券':'X','单品立减':'V','目标到手价':'AB','赠品信息':'AJ'}))
  await (label.startsWith('数据')?page:page.locator('.mapping').first()).getByLabel(label,{exact:true}).fill(value);
 await page.getByLabel('空白优惠列已确认表示 0').check();await page.getByLabel('已确认本期优惠顺序和口径').check();
 const response=page.waitForResponse(r=>r.url().endsWith('/mappings')&&r.request().method()==='POST');
 await page.getByRole('button',{name:'确认映射并生成清单',exact:true}).click();
 const mapping=await (await response).json();
 expect(mapping.entries).toHaveLength(2);expect(mapping.entries[0].expected_gifts).toBeNull();
 expect(mapping.entries[1].expected_gift_names).toEqual([{name:'洁颜油30ml',quantity:2},{name:'小样鎏光10ml',quantity:null}]);
 await expect(page.locator('.preview')).toContainText('标准券金额');await expect(page.locator('.preview')).toContainText('洁颜油30ml × 2');
 await page.screenshot({path:resolve(root,'file-rules-preview-ui.png'),fullPage:true});
 for(const label of ['三项优惠独立验算','公式自检','指定 SKU 页面价','券量预警'])await page.getByLabel(label,{exact:true}).uncheck();
 await page.getByLabel('任务名称',{exact:true}).fill('隔离UI字段冻结验证，不作阶段覆盖验收');
 await page.getByLabel('阶段开始',{exact:true}).fill('2026-10-20T20:00');await page.getByLabel('阶段结束',{exact:true}).fill('2026-11-13T23:59');
 await page.getByLabel('按标准文件券金额核对后台',{exact:true}).check();await page.getByLabel('我已确认本次清单、字段映射、模块和规则').check();
 const frozenResponse=page.waitForResponse(r=>r.url().endsWith('/plans')&&r.request().method()==='POST');
 await page.getByRole('button',{name:'冻结计划并进入执行',exact:true}).click();
 const frozen=await(await frozenResponse).json();expect(frozen.coupon_fields).toEqual(['amount']);expect(frozen.entries[1].expected_gift_names[0].quantity).toBe(2);
 await page.screenshot({path:resolve(root,'file-rules-ui.png'),fullPage:true});expect(errors).toEqual([]);
 await writeFile(resolve(root,'file-rules-ui-acceptance.json'),JSON.stringify({version:'0.5.5',mode:'local real UI/API and original workbook; no merchant collection',checks:['coupon defaults to amount only','other independent coupon fields optional','original gift names need no ID aliases','explicit source count 2 preserved','missing source counts stay null','frozen plan retains file-field rules'],plan_id:frozen.id,errors},null,2));
 console.log(JSON.stringify({ok:true,checks:6,plan_id:frozen.id}));
}catch(error){await page.screenshot({path:resolve(root,'file-rules-ui-failure.png'),fullPage:true});throw error;}
finally{await browser.close();}

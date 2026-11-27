import {chromium,expect} from '@playwright/test';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=resolve(process.argv[2]||'../_research/v0515-confirm-crash'),ctx=JSON.parse(await readFile(resolve(root,'context.private.json'),'utf8'));
const base=ctx.origin+'/api/v1',headers={Authorization:'Bearer '+ctx.ui_token};
async function api(path,body,h=headers){const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{...h,...(body?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)});const v=await r.json();if(!r.ok)throw Error(path+': '+JSON.stringify(v));return v;}
const version=(await api('/health')).version;
const code=await api('/pair/code',{scope:'merchant'}),pair=await api('/pair/redeem',{code:code.code,installation_id:'confirm-plan-regression'},{Origin:'chrome-extension://'+'a'.repeat(32)});
const collector={Authorization:'Bearer '+pair.token};
await api('/collector/status?version='+version,undefined,collector);
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];
page.on('pageerror',e=>errors.push(e.message));
try{
 await page.goto(ctx.origin+'/?session=confirm-regression#token='+ctx.ui_token);
 await expect(page.getByText('助手已连接',{exact:true})).toBeVisible();
 await page.getByLabel('上传本期机制表').setInputFiles(resolve('../碧柔机制- 10&11月最终版.xlsx'));
 await page.getByRole('button',{name:'校验并读取商品',exact:true}).click();
 await expect(page.getByRole('heading',{name:'本次核查 100 条记录'})).toBeVisible();
 await page.getByLabel('我已核对，这些行不属于本次需核查的商品').check();
 await page.getByLabel('确认本次商品清单和规则').check();
 await page.getByRole('button',{name:'确认清单，进入核验'}).click();
 await expect(page.getByRole('button',{name:'一键开始五项完整核验'})).toBeVisible({timeout:6000});
 await expect(page.getByRole('button',{name:'一键开始五项完整核验'})).toBeEnabled();
 await expect(page.getByRole('progressbar')).toHaveCount(0);
 await page.screenshot({path:resolve(root,'confirmed-before-start.png'),fullPage:true});
 await page.reload();await page.locator('nav').getByRole('button',{name:'执行',exact:true}).click();
 await expect(page.getByRole('heading',{name:'选择本期清单'})).toBeVisible();
 await expect(page.getByRole('progressbar')).toHaveCount(0);
 expect(errors).toEqual([]);
 console.log(JSON.stringify({version,checks:2,errors}));
}finally{
 await writeFile(resolve(root,`confirm-${version}.json`),JSON.stringify({version,errors,scope:'真实文件上传及确认/首次进入执行页，无商家采集'},null,2));
 await browser.close();
}

import {preview} from 'vite';
import {chromium} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {existsSync} from 'node:fs';

const project=fileURLToPath(new URL('..',import.meta.url));
const server=await preview({configFile:resolve(project,'frontend/vite.config.ts'),preview:{host:'127.0.0.1',port:19113,strictPort:true}});
const installed=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if(!installed)throw Error('本机缺少用于界面检查的 Chrome / Edge');
const browser=await chromium.launch({executablePath:installed,headless:true});
try{
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/api/v1/dashboard',route=>route.fulfill({json:{identity:{windows_user:'验收账号',device:'本地电脑'},plans:[],runs:[],alerts:[],monitors:[],mappings:[],runtime_error:null,integrity:{events:0,head:'0'.repeat(64),limitation:'本机完整性'}}}));
  await page.goto('http://127.0.0.1:19113/#token=ui-smoke',{waitUntil:'networkidle'});
  await page.getByRole('heading',{name:'建立本期复查清单'}).waitFor();
  await page.getByRole('button',{name:'执行',exact:true}).click();
  await page.getByRole('heading',{name:'执行与采集'}).waitFor();
  await page.getByRole('button',{name:'报告',exact:true}).click();
  await page.getByRole('heading',{name:'结果与缺口'}).waitFor();
  await page.getByRole('button',{name:'审计',exact:true}).click();
  await page.getByRole('heading',{name:'审计与提醒'}).waitFor();
  await page.getByRole('button',{name:'准备',exact:true}).click();
  await page.screenshot({path:resolve(project,'../_research/qa-ui.png'),fullPage:true});
  if(errors.length)throw Error('浏览器报错：'+errors.join(' | '));
  console.log('UI_SMOKE_OK: 四个页面均可打开，无浏览器运行错误');
} finally {
  await browser.close();
  await new Promise(resolve=>server.httpServer.close(resolve));
}

import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {JSDOM} from 'jsdom';

const dom=new JSDOM('<!doctype html><html><body></body></html>',{
  url:'https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary',
  runScripts:'outside-only',pretendToBeVisual:true});
const {window}=dom;
window.CSSStyleSheet=class {replaceSync(_css){}};
Object.defineProperty(window.crypto,'randomUUID',{value:()=>Math.random().toString(16).slice(2).padEnd(32,'0')});
let work={work_id:'a'.repeat(32),revision:0,updated_at:1,data:{},persisted:true};
window.chrome={runtime:{onMessage:{addListener(){}},sendMessage:async message=>({ok:true,result:
  message.op==='work_load'?work:message.op==='work_save'?(work={...work,revision:work.revision+1,data:message.payload.data}):
  message.op==='health'?{version:'0.3.0',actor:'smoke',storage:'local',audit:{valid:true,event_count:0,tip_hash:'0'.repeat(64)}}
    :{persisted:true}})}};

try{
  // All manifest content scripts must execute without module imports in Chrome's classic-script context.
  window.eval(readFileSync(resolve('dist/mini.js'),'utf8'));
  window.eval(readFileSync(resolve('dist/wechat.js'),'utf8'));
  window.eval(readFileSync(resolve('dist/widget.js'),'utf8'));
  const launcher=window.document.getElementById('rituals-price-audit-launcher');
  if(!launcher)throw new Error('launcher missing');
  launcher.click();
  await new Promise(resolve=>setTimeout(resolve,100));
  const panel=window.document.getElementById('rituals-price-audit-widget')?.shadowRoot;
  if(!panel?.textContent?.includes('审计已保存'))throw new Error('panel or native health display missing');
  const host=window.document.getElementById('rituals-price-audit-widget');
  panel.querySelector('#widget-close').click();
  await new Promise(resolve=>setTimeout(resolve,100));
  if(host.style.display!=='none')throw new Error('minimize failed');
  launcher.click();
  if(window.document.getElementById('rituals-price-audit-widget')!==host||host.style.display!=='block')throw new Error('resume failed');
  console.log('Built widget IIFE: launcher, native health, minimize and same-panel resume passed');
}finally{window.close();}

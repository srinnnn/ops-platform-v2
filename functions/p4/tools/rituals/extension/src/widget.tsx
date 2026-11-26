import React from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {App} from './panel';
import {auditEvent,flushAudit} from './audit';
import {flushWork} from './work_state';
import panelCss from './style.css?inline';

const LAUNCHER_ID='rituals-price-audit-launcher';
const HOST_ID='rituals-price-audit-widget';
let launcher:HTMLButtonElement|null=null;
let host:HTMLDivElement|null=null;
let root:Root|null=null;
let minimized=false;

// Register the platform task as early as possible before a page navigation can
// remove its query; subsequent collection always rechecks the stored binding.
if(new URLSearchParams(location.search).has('p4_task'))
  void chrome.runtime.sendMessage({type:'RITUALS_P4_BIND'}).catch(()=>{});

function supportedPage():boolean{
  if(location.origin==='https://weisas-admin.baozun.com')
    return /^#\/commodity\/(?:commoditylibrary|price)(?:[?/]|$)/.test(location.hash);
  return location.origin==='https://store.weixin.qq.com'&&location.pathname.startsWith('/shop/goods/');
}

function removeWidget(){
  root?.unmount();root=null;
  host?.remove();host=null;
  launcher?.setAttribute('aria-expanded','false');
}
let closing=false,allowUnsavedClose=false;
async function closeWidget(){
  if(closing||!host)return;
  closing=true;
  try{
    if(!allowUnsavedClose){await flushWork();await flushAudit();await auditEvent('panel.minimized',{phase:'succeeded'});}
    host.style.setProperty('display','none','important');minimized=true;
    launcher?.setAttribute('aria-expanded','false');allowUnsavedClose=false;
  }catch{
    allowUnsavedClose=true;
    const close=host?.shadowRoot?.querySelector<HTMLButtonElement>('#widget-close');
    if(close)close.textContent='保存异常：再次点击仅缩小保留本页进度，请稍后重试保存';
  }finally{closing=false;}
}

function openWidget(){
  if(!supportedPage())return;
  if(host){host.style.setProperty('display','block','important');minimized=false;launcher?.setAttribute('aria-expanded','true');
    const close=host.shadowRoot?.querySelector<HTMLButtonElement>('#widget-close');
    if(close)close.textContent='缩小（自动保存）';return;}
  host=document.createElement('div');host.id=HOST_ID;
  host.style.cssText='position:fixed!important;top:12px!important;right:12px!important;bottom:12px!important;width:min(720px,calc(100vw - 24px))!important;z-index:2147483647!important;display:block!important;';
  const shadow=host.attachShadow({mode:'open'});
  const sheet=new CSSStyleSheet();
  sheet.replaceSync(`:host{display:block;background:#f4f7fb;color:#18243c;font:14px Inter,'Microsoft YaHei',system-ui,sans-serif;box-sizing:border-box}
    :host *{box-sizing:border-box}#widget-frame{height:100%;overflow:auto;background:#f4f7fb;border:1px solid #c9d7e8;border-radius:14px;box-shadow:0 12px 40px #112b5799}
    #widget-close{position:sticky;top:8px;float:right;margin:8px 8px -40px 0;z-index:2;background:#e8eef7;color:#24456d}
    ${panelCss}`);
  shadow.adoptedStyleSheets=[sheet];
  const frame=document.createElement('div');frame.id='widget-frame';
  const close=document.createElement('button');close.id='widget-close';close.type='button';close.textContent='缩小（自动保存）';
  close.addEventListener('click',()=>void closeWidget());
  const mount=document.createElement('div');mount.id='widget-root';
  frame.append(close,mount);shadow.append(frame);document.documentElement.append(host);
  root=createRoot(mount);root.render(<App/>);
  launcher?.setAttribute('aria-expanded','true');
}

function toggleWidget(){if(host&&!minimized)void closeWidget();else openWidget();}

function updateLauncher(){
  if(!supportedPage()){void closeWidget();launcher?.remove();launcher=null;return;}
  if(launcher?.isConnected)return;
  launcher=document.createElement('button');launcher.id=LAUNCHER_ID;launcher.type='button';
  launcher.textContent='Rituals 上新核价';
  launcher.title='打开只读价格核验面板';
  launcher.setAttribute('aria-expanded','false');
  launcher.style.cssText='position:fixed!important;right:16px!important;bottom:16px!important;z-index:2147483646!important;padding:10px 16px!important;border:0!important;border-radius:10px!important;background:#1768d2!important;color:#fff!important;font:600 14px "Microsoft YaHei",sans-serif!important;box-shadow:0 6px 20px #112b5755!important;cursor:pointer!important;';
  launcher.addEventListener('click',toggleWidget);
  document.documentElement.append(launcher);
}

chrome.runtime.onMessage.addListener(message=>{if(message?.type==='RITUALS_TOGGLE_WIDGET')toggleWidget();});
window.addEventListener('hashchange',updateLauncher);
window.addEventListener('popstate',updateLauncher);
window.addEventListener('pagehide',()=>{void flushWork().catch(()=>{});});
updateLauncher();

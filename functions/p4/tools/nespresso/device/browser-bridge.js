import {trusted} from './network-reader.mjs';
import {isWriteRequest} from './read-guard.mjs';
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const encoded=v=>v instanceof RegExp?{regex:v.source,flags:v.flags}:v;
// Runs only in the selected Taobao frame through the debugger transport.
function resolveNodes(steps){
  const visible=e=>!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden';
  const text=e=>(e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const matches=(value,test,exact)=>test?.regex!==undefined?new RegExp(test.regex,test.flags).test(value):exact?value===test:value.includes(test||'');
  let roots=[document];
  for(const s of steps){
    if(s.kind==='nth'){roots=roots.length?[roots[s.index<0?roots.length+s.index:s.index]].filter(Boolean):[];continue;}
    if(s.kind==='filter'){roots=roots.filter(e=>matches(text(e),s.text,false));continue;}
    let found=[];
    for(const root of roots){
      if(s.kind==='css'){
        // The shared adapter uses :visible only on a selector's ancestor or leaf.
        for(const part of s.selector.split(',')){
          const selector=part.trim(),plain=selector.replace(/:visible/g,'');
          for(const e of root.querySelectorAll(plain)){
            if(selector.includes(':visible')){
              const before=selector.split(':visible')[0];
              const ancestor=e.matches(before)?e:e.closest(before);
              if(!ancestor||!visible(ancestor))continue;
            }
            found.push(e);
          }
        }
      }else{
        const selector=s.kind==='role'?(s.role==='button'?'button,[role=button],input[type=button],input[type=submit]':`[role="${s.role}"]`):'*';
        const els=[...root.querySelectorAll(selector)];
        found.push(...els.filter(e=>{
          const name=s.kind==='role'?(e.getAttribute('aria-label')||text(e)||e.value||''):text(e);
          if(!matches(name,s.text,s.exact))return false;
          if(s.kind==='text'&&[...e.children].some(c=>matches(text(c),s.text,s.exact)))return false;
          return true;
        }));
      }
    }
    roots=[...new Set(found)];
  }
  return roots;
}
class Locator{
  constructor(frame,steps=[]){this.frame=frame;this.steps=steps;}
  locator(selector){return new Locator(this.frame,[...this.steps,{kind:'css',selector}]);}
  getByText(text,o={}){return new Locator(this.frame,[...this.steps,{kind:'text',text:encoded(text),exact:o.exact}]);}
  getByRole(role,o={}){return new Locator(this.frame,[...this.steps,{kind:'role',role,text:encoded(o.name),exact:o.exact}]);}
  filter(o){return new Locator(this.frame,[...this.steps,{kind:'filter',text:encoded(o.hasText)}]);}
  nth(index){return new Locator(this.frame,[...this.steps,{kind:'nth',index}]);}
  last(){return this.nth(-1);}
  first(){return this.nth(0);}
  expression(){return `(${resolveNodes})(${JSON.stringify(this.steps)})`;}
  async count(){return this.frame.eval(`${this.expression()}.length`);}
  async evaluateAll(fn,arg){return this.frame.eval(`(${fn})(${this.expression()},${JSON.stringify(arg)??'undefined'})`);}
  async evaluate(fn,arg){return this.frame.eval(`(()=>{const es=${this.expression()};if(es.length!==1)throw Error('无法唯一定位元素：'+es.length);return (${fn})(es[0],${JSON.stringify(arg)??'undefined'});})()`);}
  async isVisible(){return this.evaluate(e=>!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden').catch(()=>false);}
  async innerText(){return this.evaluate(e=>e.innerText);}
  async allTextContents(){return this.evaluateAll(es=>es.map(e=>e.textContent));}
  async getAttribute(name){return this.evaluate((e,n)=>e.getAttribute(n),name);}
  async scrollIntoViewIfNeeded(){await this.evaluate(e=>e.scrollIntoView({block:'center',inline:'center'}));}
  async waitFor({state='visible',timeout=5000}={}){const end=Date.now()+timeout;while(Date.now()<end){if(state==='attached'?await this.count():await this.isVisible())return;await delay(100);}throw Error('等待页面元素超时：'+this.steps.filter(s=>s.selector).map(s=>s.selector).join(' → '));}
  async click({timeout=10000,modifiers=0}={}){
    const end=Date.now()+timeout;let reason='';
    while(Date.now()<end){try{
      const page=this.frame.page||this.frame;
      await page.command('Page.bringToFront');
      await this.scrollIntoViewIfNeeded();
      const point=await this.evaluate(e=>{
        if(e.disabled||e.getAttribute('aria-disabled')==='true')throw Error('按钮“'+(e.innerText||e.getAttribute('aria-label')||e.tagName).trim().slice(0,60)+'”仍处于禁用状态');
        const r=e.getBoundingClientRect(),top=document.elementFromPoint((r.left+r.right)/2,(r.top+r.bottom)/2);
        if(!top||!(e.contains(top)||top.contains(e)))throw Error('页面浮层遮挡按钮');
        return {x:(r.left+r.right)/2,y:(r.top+r.bottom)/2};
      });
      const top=this.frame.topPoint?await this.frame.topPoint(point):point;
      await page.command('Input.dispatchMouseEvent',{type:'mouseMoved',...top,modifiers});
      await page.command('Input.dispatchMouseEvent',{type:'mousePressed',...top,button:'left',clickCount:1,modifiers});
      await page.command('Input.dispatchMouseEvent',{type:'mouseReleased',...top,button:'left',clickCount:1,modifiers});return;
    }catch(e){reason=e.message;await delay(150);}}
    throw Error(reason||'点击超时');
  }
  async fill(value){
    const page=this.frame.page||this.frame,target=String(value);
    for(const charwise of [false,true]){
      await this.click();
      await this.evaluate(e=>{if(e.disabled||e.readOnly)throw Error('输入框不可编辑');e.focus();if(document.activeElement!==e)throw Error('输入框未取得焦点');});
      // Use real select-all/backspace events. React date controls can reset
      // script selection on focus and reject a whole-date paste.
      for(const type of ['keyDown','keyUp'])await page.command('Input.dispatchKeyEvent',{type,key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2});
      for(const type of ['keyDown','keyUp'])await page.command('Input.dispatchKeyEvent',{type,key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});
      for(const text of charwise?[...target]:[target]){await page.command('Input.insertText',{text});if(charwise)await delay(40);}
      const end=Date.now()+1200;
      while(Date.now()<end){if(await this.evaluate(e=>e.value)===target)return;await delay(100);}
    }
    const actual=await this.evaluate(e=>e.value);
    throw Error(`日期输入校验失败：目标 ${target}，实际 ${actual||'空'}；未点击确认`);
  }
  async press(key){const page=this.frame.page||this.frame;await page.command('Page.bringToFront');await this.evaluate(e=>e.focus());const code=key==='Tab'?9:key==='Enter'?13:0;await page.command('Input.dispatchKeyEvent',{type:'keyDown',key,code:key,windowsVirtualKeyCode:code});await page.command('Input.dispatchKeyEvent',{type:'keyUp',key,code:key,windowsVirtualKeyCode:code});}
  async selectOption({label}){await this.evaluate((e,label)=>{const o=[...e.options].find(o=>o.label===label);if(!o)throw Error('没有指定状态');e.value=o.value;e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));},label);}
  async evaluateHandle(fn){const marker='h'+crypto.randomUUID();await this.frame.eval(`(()=>{const es=${this.expression()};if(es.length!==1)throw Error('元素不唯一');const e=(${fn})(es[0]);e.setAttribute('data-nestle-handle',${JSON.stringify(marker)});})()`);return {asElement:()=>this.frame.locator(`[data-nestle-handle="${marker}"]`),dispose:async()=>{}};}
}
export class Frame extends Locator{
  constructor(page,sessionId,context){super(null);this.frame=this;this.page=page;this.sessionId=sessionId;this.context=context;}
  url(){return this.page.frameUrls.get(this.context.auxData?.frameId)||this.context.origin||'';}
  parentFrame(){const id=this.page.frameParents.get(this.context.auxData?.frameId);return id?this.page.frames().find(f=>f.context.auxData?.frameId===id)||null:null;}
  async topPoint(point){
    const parent=this.parentFrame();
    if(!parent){if(this.context.auxData?.frameId!==this.page.rootFrame)throw Error('无法确认跨域页面位置，未点击');return point;}
    const owner=await this.page.command('DOM.getFrameOwner',{frameId:this.context.auxData.frameId},parent.sessionId);
    const resolved=await this.page.command('DOM.resolveNode',{backendNodeId:owner.backendNodeId},parent.sessionId);
    const objectId=resolved.object.objectId;
    try{
      const r=await this.page.command('Runtime.callFunctionOn',{objectId,functionDeclaration:'function(point){const r=this.getBoundingClientRect(),x=r.left+(point.x+this.clientLeft)*r.width/this.offsetWidth,y=r.top+(point.y+this.clientTop)*r.height/this.offsetHeight,top=this.ownerDocument.elementFromPoint(x,y);return {x,y,hit:top===this||this.contains(top)}}',arguments:[{value:point}],returnByValue:true},parent.sessionId);
      const b=r.result?.value;
      if(r.exceptionDetails||!b||!Number.isFinite(b.x)||!Number.isFinite(b.y))throw Error('无法确认跨域页面点击位置，未发送点击');
      if(!b.hit)throw Error('跨域页面被浮层遮挡，未发送点击');
      return await parent.topPoint({x:b.x,y:b.y});
    }
    finally{await this.page.command('Runtime.releaseObject',{objectId},parent.sessionId).catch(()=>{});}
  }
  async frameElement(){
    const parent=this.parentFrame();if(!parent)throw Error('未识别详情父页面');
    const owner=await this.page.command('DOM.getFrameOwner',{frameId:this.context.auxData.frameId},parent.sessionId);
    const resolved=await this.page.command('DOM.resolveNode',{backendNodeId:owner.backendNodeId},parent.sessionId);
    const objectId=resolved.object.objectId;
    return {isVisible:async()=>{const r=await this.page.command('Runtime.callFunctionOn',{objectId,functionDeclaration:"function(){return !!this.getClientRects().length&&getComputedStyle(this).visibility!=='hidden'}",returnByValue:true},parent.sessionId);return !!r.result.value;},dispose:()=>this.page.command('Runtime.releaseObject',{objectId},parent.sessionId).catch(()=>{})};
  }
  async eval(expression){
    const live=this.page.framesMap.get((this.sessionId||'')+':'+this.context.id);
    if(live!==this){
      const replacement=this.page.frames().find(f=>f.context.auxData?.frameId===this.context.auxData?.frameId);
      if(replacement)return replacement.eval(expression);
      throw Error('目标页面已切换，等待重新定位后再读取；未使用旧页面数据');
    }
    let r;
    try{r=await this.page.command('Runtime.evaluate',{expression,...(this.context.uniqueId?{uniqueContextId:this.context.uniqueId}:{contextId:this.context.id}),returnByValue:true,awaitPromise:true},this.sessionId);}
    catch(e){
      if(e.code!=='CONTEXT_LOST'&&!/Cannot find context|Execution context was destroyed|Cannot find execution context/i.test(e.message))throw e;
      const key=(this.sessionId||'')+':'+this.context.id;
      if(this.page.framesMap.get(key)===this)this.page.framesMap.delete(key);
      throw Error('目标页面已切换，浏览器上下文已失效，请等待重新定位；未使用旧页面数据');
    }
    if(r.exceptionDetails)throw Error((r.exceptionDetails.exception?.description||r.exceptionDetails.text).split('\n')[0].replace(/^Error:\s*/,''));return r.result.value;
  }
  async evaluate(fn,arg){return this.eval(`(${fn})(${JSON.stringify(arg)??'undefined'})`);}
}
export class Page extends Locator{
  constructor(context,tab){super(null);this.context=context;this.tab=tab;this.framesMap=new Map();this.frameUrls=new Map();this.frameParents=new Map();this.requests=new Map();this.listeners=new Map();this.sessions=new Set();this.closed=false;this.frame=this;}
  url(){return this.tab.url||'';}
  isClosed(){return this.closed;}
  setDefaultTimeout(){}
  frames(){return [...this.framesMap.values()];}
  main(){return this.frames().find(f=>!f.sessionId&&f.context.auxData?.isDefault&&f.context.auxData?.frameId===this.rootFrame);}
  async eval(expr){const frame=this.main();if(!frame)throw Error('后台页面仍在加载');return frame.eval(expr);}
  async evaluate(fn,arg){return this.eval(`(${fn})(${JSON.stringify(arg)??'undefined'})`);}
  async command(method,params={},sessionId){
    try{return await chrome.debugger.sendCommand({tabId:this.tab.id,...(sessionId?{sessionId}:{})},method,params);}
    catch(e){
      if(!/Cannot find context|Cannot find execution context|Execution context was destroyed|Cannot find object with given id/i.test(e.message)||['Runtime.enable','Runtime.disable'].includes(method))throw e;
      await this.refreshContexts(sessionId).catch(()=>{});
      const error=Error('目标页面已切换，已重新同步浏览器上下文，请等待重新定位（'+method+'）');error.code='CONTEXT_LOST';throw error;
    }
  }
  async refreshContexts(sessionId){
    this.refreshingContexts??=new Map();const key=sessionId||'';
    if(this.refreshingContexts.has(key))return this.refreshingContexts.get(key);
    const pending=(async()=>{
      for(const [k,f] of this.framesMap)if(f.sessionId===sessionId)this.framesMap.delete(k);
      await this.command('Runtime.disable',{},sessionId);
      await this.command('Runtime.enable',{},sessionId);
    })();
    this.refreshingContexts.set(key,pending);try{await pending;}finally{this.refreshingContexts.delete(key);}
  }
  on(name,fn){if(!this.listeners.has(name))this.listeners.set(name,new Set());this.listeners.get(name).add(fn);}
  off(name,fn){this.listeners.get(name)?.delete(fn);}
  emit(name,data){for(const fn of this.listeners.get(name)||[])fn(data);}
  waitForResponse(test,{timeout=25000}={}){return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{this.off('response',handler);reject(Error('后台列表请求超时'));},timeout);const handler=r=>{if(test(r)){clearTimeout(timer);this.off('response',handler);resolve(r);}};this.on('response',handler);});}
  async title(){return this.eval('document.title');}
  async goto(url){if(!trusted(url))throw Error('禁止打开非千牛后台地址');const previous=this.main();await chrome.tabs.update(this.tab.id,{url});await this.context.waitLoaded(this,previous);}
  // Step back one history entry. The caller polls for its own landing signal,
  // so a same-document back (drawer) and a cross-document back behave alike.
  async goBack(){try{await this.eval('history.back()');}catch(e){if(!/context|destroyed|目标页面已切换/i.test(e.message))throw e;}}
  async close(){await chrome.tabs.remove(this.tab.id);}
  async initialize(sessionId){
    this.sessions.add(sessionId||'');
    await this.command('Runtime.enable',{},sessionId);
    await this.command('Network.enable',{maxTotalBufferSize:10000000,maxResourceBufferSize:5000000},sessionId);
    await this.command('Page.enable',{},sessionId).catch(()=>{});
    const tree=await this.command('Page.getFrameTree',{},sessionId).catch(()=>null);
    if(tree){const walk=(t,parent)=>{this.frameUrls.set(t.frame.id,t.frame.url);if(parent)this.frameParents.set(t.frame.id,parent);for(const c of t.childFrames||[])walk(c,t.frame.id);};walk(tree.frameTree);if(!sessionId)this.rootFrame=tree.frameTree.frame.id;}
    await this.command('Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:true,flatten:true,filter:[{type:'iframe',exclude:false},{exclude:true}]},sessionId);
    if(sessionId)await this.command('Runtime.runIfWaitingForDebugger',{},sessionId);
  }
  async event(source,method,p){
    const sessionId=source.sessionId,key=(sessionId||'')+':'+p.requestId;
    if(method==='Target.attachedToTarget'){try{await this.initialize(p.sessionId);}catch(e){this.context.log('跨域详情连接失败：'+e.message);}finally{await this.command('Runtime.runIfWaitingForDebugger',{},p.sessionId).catch(()=>{});}return;}
    if(method==='Target.detachedFromTarget'){this.sessions.delete(p.sessionId);for(const [k,f] of this.framesMap)if(f.sessionId===p.sessionId)this.framesMap.delete(k);return;}
    if(method==='Page.frameAttached'){this.frameParents.set(p.frameId,p.parentFrameId);return;}
    if(method==='Runtime.executionContextCreated'){
      if(p.context.auxData?.isDefault){
        for(const [k,f]of this.framesMap)if(f.context.auxData?.frameId===p.context.auxData.frameId)this.framesMap.delete(k);
        const f=new Frame(this,sessionId,p.context);this.framesMap.set((sessionId||'')+':'+p.context.id,f);
      }return;
    }
    if(method==='Runtime.executionContextDestroyed'){const key=(sessionId||'')+':'+p.executionContextId,current=this.framesMap.get(key);if(!p.executionContextUniqueId||current?.context.uniqueId===p.executionContextUniqueId)this.framesMap.delete(key);return;}
    if(method==='Runtime.executionContextsCleared'){for(const [k,f] of this.framesMap)if(f.sessionId===sessionId)this.framesMap.delete(k);return;}
    if(method==='Page.frameNavigated'){this.frameUrls.set(p.frame.id,p.frame.url);if(p.frame.parentId)this.frameParents.set(p.frame.id,p.frame.parentId);if(!p.frame.parentId&&!sessionId){this.rootFrame=p.frame.id;this.tab.url=p.frame.url;}return;}
    if(method==='Network.requestWillBeSent'){
      // CDP exposes CORS preflights, unlike Playwright's request abstraction.
      // They share the query URL but have no response body to collect.
      if(p.type==='Preflight'||p.request.method==='OPTIONS')return;
      const req={url:()=>p.request.url,method:()=>p.request.method,resourceType:()=>p.type==='XHR'?'xhr':(p.type||'').toLowerCase()};
      this.requests.set(key,{req});if(this.requests.size>500)this.requests.delete(this.requests.keys().next().value);this.emit('request',req);return;
    }
    const item=this.requests.get(key);if(!item)return;
    if(method==='Network.loadingFailed'){
      if(isWriteRequest(item.req.url()))this.context.network.blockedCount=(this.context.network.blockedCount||0)+1;
      item.done?.();item.failed=true;return;
    }
    if(method==='Network.loadingFinished'){item.finished=true;item.done?.();return;}
    if(method==='Network.responseReceived'){
      const headers=Object.fromEntries(Object.entries(p.response.headers).map(([k,v])=>[k.toLowerCase(),String(v)]));
      const finished=()=>item.finished||item.failed?Promise.resolve():item.wait??=(new Promise(resolve=>{item.done=resolve;setTimeout(resolve,15000);}));
      const body=()=>item.body??=(async()=>{await finished();const r=await this.command('Network.getResponseBody',{requestId:p.requestId},sessionId);return r.base64Encoded?new TextDecoder().decode(Uint8Array.from(atob(r.body),c=>c.charCodeAt(0))):r.body;})();
      this.emit('response',{url:()=>p.response.url,request:()=>item.req,ok:()=>p.response.status>=200&&p.response.status<300,status:()=>p.response.status,headers:()=>headers,finished,text:body,json:async()=>JSON.parse(await body())});
    }
  }
}
export class ExtensionBrowser{
  constructor(network,log){this.network=network;this.log=log;this.items=new Map();this.connecting=new Map();
    chrome.debugger.onEvent.addListener((source,method,p)=>this.items.get(source.tabId)?.event(source,method,p).catch(e=>log('浏览器事件：'+e.message)));
    chrome.debugger.onDetach.addListener(source=>{const p=this.items.get(source.tabId);if(p){p.closed=true;this.items.delete(source.tabId);log('后台连接已断开，已保存的结果可续查。');}});
    chrome.tabs.onUpdated.addListener((id,change,tab)=>{const p=this.items.get(id);if(p&&change.url)p.tab.url=change.url;
      else if(tab&&this.items.has(tab.openerTabId)&&trusted(change.url||tab.url||tab.pendingUrl||''))this.attach({...tab,url:change.url||tab.url}).catch(e=>log(e.message));
    });
    chrome.tabs.onCreated.addListener(tab=>{if(this.items.has(tab.openerTabId)&&trusted(tab.url||tab.pendingUrl||''))this.attach(tab).catch(e=>log(e.message));});
    // Every attached tab gets two session rules. Detail tabs are now opened per
    // product, so release them on close instead of leaking rules for the whole
    // browser session.
    chrome.tabs.onRemoved.addListener(id=>{this.items.delete(id);this.releaseRules(id).catch(()=>{});});
  }
  pages(){return [...this.items.values()].filter(p=>!p.closed);}
  // A tab opened by Ctrl+点击 may exist before chrome.tabs.onCreated has run our
  // async attach (or before the tab reports a trusted url). The adapter polls
  // these helpers so a detail tab is never missed just because the event lost
  // the race with the next click.
  async tabsMark(){return new Set((await chrome.tabs.query({})).map(t=>t.id).filter(id=>id!==undefined));}
  async openedSince(mark){
    const tabs=(await chrome.tabs.query({})).filter(t=>t.id!==undefined&&!mark.has(t.id)
      &&(t.openerTabId===undefined||this.items.has(t.openerTabId))
      &&trusted(t.url||t.pendingUrl||''));
    for(const tab of tabs){
      const attached=this.items.get(tab.id);
      if(attached&&!attached.closed)return attached;
      for(let i=0;i<10;i++){
        try{return await this.attach(tab);}
        catch(e){if(i===9){this.log('详情新标签连接失败：'+e.message);await chrome.tabs.remove(tab.id).catch(()=>{});}else await delay(150);}
      }
    }
    return null;
  }
  // Close detail tabs that the Ctrl+点击 opened but could not be connected to,
  // so an unrecognized layout does not leave one stray tab per product.
  async closeOpenedSince(mark){
    let closed=0;
    for(const tab of (await chrome.tabs.query({})).filter(t=>t.id!==undefined&&!mark.has(t.id)
      &&(t.openerTabId===undefined||this.items.has(t.openerTabId))
      &&trusted(t.url||t.pendingUrl||''))){
      const page=this.items.get(tab.id);
      if(page)await page.close().catch(()=>{});
      else await chrome.tabs.remove(tab.id).catch(()=>{});
      closed++;
    }
    return closed;
  }
  async releaseRules(tabId){
    const rules=await chrome.declarativeNetRequest.getSessionRules();
    const ids=rules.filter(r=>r.condition.tabIds?.includes(tabId)).map(r=>r.id);
    if(ids.length)await chrome.declarativeNetRequest.updateSessionRules({removeRuleIds:ids});
  }
  async protect(tabId){
    const previous=this.protection||Promise.resolve();let release;
    this.protection=new Promise(r=>release=r);await previous;
    try{
    const rules=await chrome.declarativeNetRequest.getSessionRules();
    const max=Math.max(100,...rules.map(r=>r.id));
    const regexes=['^https://[^/]+/([^?]*/)?play3/apply/','^https://[^/]+/([^?]*/)?(submit|save|update|delete|remove|withdraw|cancel|record_apply)[^/?]*[.](do|json)([?].*)?$'];
    await chrome.declarativeNetRequest.updateSessionRules({removeRuleIds:rules.filter(r=>r.condition.tabIds?.includes(tabId)).map(r=>r.id),addRules:regexes.map((regexFilter,i)=>({id:max+i+1,priority:1,action:{type:'block'},condition:{regexFilter,isUrlFilterCaseSensitive:false,tabIds:[tabId],requestDomains:['taobao.com','tmall.com','alibaba.com']}}))});
    }finally{release();}
  }
  async attach(tab){
    if(this.items.has(tab.id))return this.items.get(tab.id);
    if(this.connecting.has(tab.id))return this.connecting.get(tab.id);
    const promise=(async()=>{
      await this.protect(tab.id);
      const {attachedTabs=[]}=await chrome.storage.session.get('attachedTabs');
      // Only release connections that this extension previously registered.
      // Other debuggers (e.g. the user's DevTools) are never detached here.
      if(attachedTabs.includes(tab.id))await chrome.debugger.detach({tabId:tab.id}).catch(()=>{});
      await chrome.debugger.attach({tabId:tab.id},'1.3');
      const p=new Page(this,tab);this.items.set(tab.id,p);this.network.watch(p);
      try{await p.initialize();await chrome.storage.session.set({attachedTabs:[...this.items.keys()]});return p;}
      catch(e){await chrome.debugger.detach({tabId:tab.id}).catch(()=>{});this.items.delete(tab.id);throw e;}
    })();this.connecting.set(tab.id,promise);try{return await promise;}finally{this.connecting.delete(tab.id);}
  }
  async connect(){
    const current=await chrome.tabs.getCurrent(),{workbenchId}=await chrome.storage.session.get('workbenchId');
    if(workbenchId&&workbenchId!==current.id){const other=await chrome.tabs.get(workbenchId).catch(()=>null);if(other?.url===chrome.runtime.getURL('collector.html'))throw Error('已有复查工作台打开，请使用原来的工作台，避免同时操作同一后台。');}
    const tabs=(await chrome.tabs.query({})).filter(t=>trusted(t.url||'')&&/^(work|myseller)\.taobao\.com$/.test(new URL(t.url).hostname));
    if(!tabs.length){await chrome.tabs.create({url:'https://work.taobao.com/'});throw Error('已打开千牛，请手动登录后再点击连接后台。');}
    if(tabs.length!==1)throw Error('无法确认唯一千牛工作台。');
    for(const t of tabs)await this.attach(t);
    await chrome.storage.session.set({workbenchId:current.id});
    return this;
  }
  async waitLoaded(page,previous){const end=Date.now()+30000;while(Date.now()<end){const current=page.main();if(current&&current!==previous&&await current.eval("document.readyState!=='loading'").catch(()=>false))return;await delay(100);}throw Error('跳转后新页面未就绪，已停止，未读取跳转前的旧页面');}
  async newPage(){const tab=await chrome.tabs.create({url:'about:blank',active:false});return this.attach(tab);}
}

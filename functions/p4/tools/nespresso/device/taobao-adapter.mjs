import {readPriceTable} from './dom-reader.mjs';
import {setDateRange,assertDateRange} from './date-filter.mjs';
import {scopeList} from './list-scope.mjs';
import {dismissNotifications,clickListEntry} from './browser-ui.mjs';
import {statuses,normalize} from './fields.mjs';
import {trusted,knownJuRows} from './network-reader.mjs';
import {selectedProduct,readSinglePrice,markDetailProduct,detailCardDiagnostic} from './detail-metadata.mjs';
const delay=ms=>new Promise(r=>setTimeout(r,ms));
// Drawer-scoped close buttons only. A bare [aria-label="关闭"] also matches the
// notification toast, so closing "the detail" could close the wrong layer and
// leave the detail overlay open to swallow the next 编辑商品 click.
const detailCloseSelector='.next-drawer-close,.ant-drawer-close,.next-drawer [aria-label="关闭"],.next-drawer [aria-label="Close"],.ant-drawer [aria-label="关闭"],.ant-drawer [aria-label="Close"]';
export const textPattern=text=>new RegExp('^\\s*'+[...String(text).normalize('NFKC')].map(c=>c==='('? '[（(]':c===')'?'[）)]':c.replace(/[.*+?^${}|[\]\\]/g,'\\$&')).join('\\s*')+'\\s*$');
export async function visible(locator,last=false){
  const index=await locator.evaluateAll((elements,last)=>{
    const indices=Array.from({length:elements.length},(_,i)=>last?elements.length-i-1:i);
    return indices.find(i=>elements[i].getClientRects().length&&getComputedStyle(elements[i]).visibility!=='hidden')??-1;
  },last);
  return index<0?null:locator.nth(index);
}
// Channel selection must come from the channel strip, never a product card.
export function readLiveChannel(){
  document.querySelectorAll('[data-nestle-live-channel]').forEach(e=>e.removeAttribute('data-nestle-live-channel'));
  const labels=['百亿补贴','天天热卖','88会员','天猫U先','免费试用','淘宝直播','超级品牌日','学生价','国家补贴'];
  const shown=e=>!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden';
  const text=e=>(e.innerText||e.textContent||'').replace(/\s/g,'');
  // textContent never forces layout and always contains innerText's content,
  // so prefilter with it and confirm with innerText on the few survivors only.
  const brief=e=>{const t=e.textContent||'';return t.length<=40&&t.includes('淘宝直播');};
  let candidates=[...document.querySelectorAll('*')].filter(brief);
  candidates=candidates.filter(e=>shown(e)&&text(e)==='淘宝直播'&&![...e.children].some(c=>brief(c)&&text(c)==='淘宝直播'));
  // Rare fallback (label carries long hidden text): the original full scan.
  if(!candidates.length)candidates=[...document.querySelectorAll('*')].filter(e=>shown(e)&&text(e)==='淘宝直播'&&![...e.children].some(c=>text(c)==='淘宝直播'));
  const found=[];
  for(const leaf of candidates){
    let button=leaf;
    for(let depth=0;button?.parentElement&&depth<4;depth++,button=button.parentElement){
      const strip=button.parentElement;
      if(strip===document.body||strip.closest('tr,td,[data-nestle-entry]'))break;
      const names=new Set([...strip.children].map(text).filter(t=>labels.includes(t)));
      if(names.size<3||!names.has('淘宝直播'))continue;
      const selected=[leaf,button].some(e=>e.getAttribute('aria-selected')==='true'||e.getAttribute('aria-pressed')==='true'||['page','true'].includes(e.getAttribute('aria-current'))||['active','selected','checked'].includes(e.getAttribute('data-state'))||/(?:^|[-_\s])(active|selected|current|checked)(?:$|[-_\s])|isActive|isSelected/.test(String(e.className)));
      found.push({button,selected});break;
    }
  }
  if(found.length!==1)return {found:false,selected:false};
  found[0].button.setAttribute('data-nestle-live-channel','true');
  return {found:true,selected:found[0].selected};
}
// The 已报活动 and 已报商品 tabs share the same filter area, so only the tab
// strip can tell them apart. When the strip is recognizable, verify that the
// 已报商品 tab is the active one; when it is not recognizable, keep old behavior.
export function readListTab(){
  const tabs=new Set(['已报活动','已报商品','营销费用']);
  const shown=e=>!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden';
  const text=e=>(e.innerText||e.textContent||'').replace(/\s/g,'');
  const active=e=>e.getAttribute('aria-selected')==='true'||e.getAttribute('aria-pressed')==='true'||['page','true'].includes(e.getAttribute('aria-current'))||['active','selected','checked'].includes(e.getAttribute('data-state'))||/(?:^|[-_\s])(active|selected|current|checked)(?:$|[-_\s])|isActive|isSelected/.test(String(e.className));
  const leaves=[...document.querySelectorAll('a,button,span,div,li')].filter(e=>{const t=e.textContent||'';return t.length<=20&&t.includes('已报商品');});
  const strips=new Set();
  for(const leaf of leaves){
    if(!shown(leaf))continue;
    let node=leaf;
    for(let depth=0;node?.parentElement&&depth<4;depth++,node=node.parentElement){
      const strip=node.parentElement;
      if(strip===document.body||strip.closest('tr,td,.next-drawer,.ant-drawer'))break;
      const names=new Set([...strip.children].map(text).filter(t=>tabs.has(t)));
      if(names.size<3)continue;
      strips.add(strip);break;
    }
  }
  if(strips.size!==1)return {found:false,active:false};
  const tab=[...[...strips][0].children].find(e=>text(e)==='已报商品');
  return {found:true,active:!!tab&&active(tab)};
}
export function isLiveEntry(entry){
  const activity=String(entry.activityText??entry.text??'').split(/活动名称/)[0];
  return /(?:^|[\n\t])\s*淘宝直播\s*(?:[\n\t]|$)/.test(activity);
}
export function discoverList(target){
  if(!target)document.querySelectorAll('[data-nestle-entry]').forEach(e=>e.removeAttribute('data-nestle-entry'));
  const shown=e=>!!e.getClientRects().length&&getComputedStyle(e).visibility==='visible'&&!e.closest('[hidden],.next-drawer,.ant-drawer');
  const identity=e=>{
    // textContent is a superset of innerText; skip rows that cannot match
    // before paying for innerText (which forces a layout pass).
    const raw=e?.textContent||'';
    if(!raw.includes('商品')||!raw.includes('营销'))return null;
    const text=e.innerText||'';
    const products=[...text.matchAll(/商品\s*ID\s*[:：]?\s*(\d+)/gi)].map(m=>m[1]);
    const marketing=[...text.matchAll(/营销\s*ID\s*[:：]?\s*(\d+)/gi)].map(m=>m[1]);
    if(new Set(products).size!==1||new Set(marketing).size!==1)return null;
    return {productId:products[0],marketingId:marketing[0]};
  };
  // innerText forces a layout pass per call; prefilter candidates by
  // textContent (a superset of innerText, no layout) and confirm after.
  const ACTION=/^(编辑商品|查看商品|完善商品)$/;
  const actionWord=/编辑商品|查看商品|完善商品/;
  const action=e=>{const t=e.textContent||'';return t.length<=24&&actionWord.test(t)&&ACTION.test(e.innerText?.trim()||'');};
  const childAction=c=>{const t=c.textContent||'';return t.length<=24&&actionWord.test(t)&&ACTION.test(c.innerText?.trim()||'');};
  const candidates=document.querySelectorAll(target?.selector||'a,button,span,div');
  if(target&&candidates.length!==1)return false;
  const els=[...candidates].filter(e=>action(e)&&shown(e)&&![...e.children].some(childAction));
  const entries=[],byKey=new Map();
  for(const el of els){
    let row=el.closest('tr');
    if(row&&!identity(row)){
      // A fixed operation column may omit identity cells. Match its row index
      // to exactly one full row in the SAME table, never climb to the table.
      const cell=el.closest('td'),index=cell?.getAttribute('data-next-table-row');
      const fixed=el.closest('.next-table-lock-right');
      const table=fixed?.parentElement.matches('.next-table-inner')?fixed.parentElement:el.closest('.next-table');
      const matches=table&&/^\d+$/.test(index||'')?[...table.querySelectorAll('tr')].filter(r=>!r.closest('.next-table-lock-left,.next-table-lock-right')&&identity(r)&&[...r.cells].some(c=>c.getAttribute('data-next-table-row')===index)):[];
      if(matches.length!==1)continue;row=matches[0];
    }
    if(!row){
      let card=el.parentElement;
      while(card&&card!==document.body&&!card.querySelector('table')){if(identity(card)){row=card;break;}card=card.parentElement;}
    }
    const ids=identity(row);if(!ids)continue;
    const key=ids.productId+':'+ids.marketingId,text=row.innerText;
    if(target){
      const cells=[...row.querySelectorAll(':scope > td')];
      return key===target.key&&el.innerText.trim()===target.action
        &&(cells[1]?.innerText??text)===target.activityText
        &&(cells[4]?.innerText.trim()||'')===target.statusText;
    }
    if(byKey.has(key)){
      if(el.closest('.next-table-lock-right')){const existing=byKey.get(key);document.querySelectorAll(`[data-nestle-entry="${existing.index}"]`).forEach(e=>e.removeAttribute('data-nestle-entry'));el.setAttribute('data-nestle-entry',String(existing.index));}
      continue;
    }
    const index=entries.length;el.setAttribute('data-nestle-entry',String(index));
    const cells=[...row.querySelectorAll(':scope > td')];
    const item={...ids,key,index,selector:`[data-nestle-entry="${index}"]`,text:text.slice(0,1800),activity:text.match(/活动名称\s*[:：]?\s*([\s\S]*?)(?:报名时间|活动时间|$)/)?.[1]?.trim()||ids.marketingId,activityText:cells[1]?.innerText??text,href:el.closest('a')?.getAttribute('href')||'',action:el.innerText.trim(),statusText:cells[4]?.innerText.trim()||''};
    entries.push(item);byKey.set(key,item);
  }
  if(target)return false;
  const unsupported=[...document.querySelectorAll('tr')].filter(shown).map(row=>{const ids=identity(row);return ids?{...ids,key:ids.productId+':'+ids.marketingId,activityText:row.querySelectorAll(':scope > td')[1]?.innerText||''}:null;}).filter(e=>e&&!byKey.has(e.key));
  // Only read the full-page text when the list looks empty; both an empty body
  // check and innerText trigger layout work that polling pays for repeatedly.
  const emptyPage=!entries.length&&!unsupported.length;
  const text=emptyPage?(document.body.innerText||''):'';
  // Only an apparently empty list needs the page text: the row list already
  // proves the response landed, and both reads cost a full-page serialisation
  // on every poll.
  const totalText=emptyPage?(document.body.textContent||''):'';
  return {entries,unsupported,empty:/暂无数据|暂无商品|没有符合条件|共\s*0\s*条|无搜索结果/.test(text),total:Number(totalText.match(/共\s*(\d+)\s*条/)?.[1]??NaN)};
}
export function markNavigation(label){
  document.querySelectorAll('[data-nestle-navigation]').forEach(e=>e.removeAttribute('data-nestle-navigation'));
  const text=e=>(e.innerText||e.textContent||'').replace(/\s/g,'');
  const nodes=[...document.querySelectorAll('a,button,span,div,li')].filter(e=>e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&!e.closest('table,.next-table,.next-drawer,.ant-drawer')&&text(e)===label&&![...e.children].some(c=>text(c)===label));
  if(nodes.length!==1)return false;
  nodes[0].setAttribute('data-nestle-navigation','true');return true;
}
export class TaobaoAdapter{
  constructor(context,network,log,shouldStop=()=>false){this.context=context;this.network=network;this.log=log;this.shouldStop=shouldStop;this.onActivity=()=>{};}
  check(){if(this.shouldStop())throw Error('用户已停止');}
  async pages(){return this.context.pages().filter(p=>!p.isClosed()&&trusted(p.url()));}
  async frameVisible(frame){
    // Frame visibility barely changes within one polling cycle; cache briefly
    // so repeated findFrame passes stop re-walking the CDP parent chain. Each
    // walk costs four CDP round trips per ancestor level while the detail wait
    // polls every ~200ms, so an 800ms cache was cold on nearly every poll —
    // measured at ~0.95s per poll in the 2026-11-12 run log.
    this.visibleCache??=new WeakMap();
    const now=Date.now(),cached=this.visibleCache.get(frame);
    if(cached&&now-cached.time<3000)return cached.value;
    let f=frame,visible=true;
    while(f.parentFrame()){
      const element=await f.frameElement();
      const shown=await element.isVisible();
      await element.dispose();
      if(!shown){visible=false;break;}
      f=f.parentFrame();
    }
    this.visibleCache.set(frame,{time:now,value:visible});
    return visible;
  }
  async findFrame(page,predicate){
    // Try recently matched frames first. Predicates and visibility checks are
    // unchanged, so results only differ if several frames match at once.
    // The predicate is one CDP call, the visibility walk is four per ancestor
    // level, so test the predicate first: frames that cannot match (the vast
    // majority on every poll) never pay for the walk.
    this.frameHints??=[];
    const frames=page.frames();
    this.frameHints=this.frameHints.filter(f=>frames.includes(f));
    const ordered=[...this.frameHints,...frames.filter(f=>!this.frameHints.includes(f))];
    for(const f of ordered){
      try{
        if(await predicate(f)&&await this.frameVisible(f)){
          const i=this.frameHints.indexOf(f);if(i>=0)this.frameHints.splice(i,1);
          this.frameHints.unshift(f);if(this.frameHints.length>3)this.frameHints.pop();
          return f;
        }
      }catch{}
    }
    return null;
  }
  async filterFrame(page){
    this.listFrames??=new WeakMap();
    const cached=this.listFrames.get(page);
    if(cached&&page.frames().includes(cached))try{
      if(await this.frameVisible(cached)&&await cached.locator('[data-nestle-filter-label="true"]').evaluateAll(es=>es.length===1&&es[0].getClientRects().length>0&&getComputedStyle(es[0]).visibility!=='hidden'&&(es[0].innerText||es[0].textContent||'').replace(/\s+/g,' ').trim()==='商品报名状态'))return cached;
    }catch{}
    this.listFrames.delete(page);
    const frame=await this.findFrame(page,async f=>{
      const label=await visible(f.getByText('商品报名状态',{exact:true}));
      if(!label)return false;
      await label.evaluate(e=>e.setAttribute('data-nestle-filter-label','true'));return true;
    });
    if(frame)this.listFrames.set(page,frame);return frame;
  }
  async listState(page){
    const frame=await this.filterFrame(page);
    if(!frame)return {channel:{found:false,selected:false},tab:{found:false,active:false}};
    return {channel:await frame.evaluate(readLiveChannel),tab:await frame.evaluate(readListTab)};
  }
  async assertLiveChannel(page){
    const state=await this.listState(page);
    if(!state.channel.selected)throw Error('淘宝直播频道校验失败：已停止，未采集其他频道。请在已报商品中选中“淘宝直播”后开始新复查。');
    if(state.tab.found&&!state.tab.active)throw Error('页签校验失败：当前不在“已报商品”页签（可能是“已报活动”），已停止；请切换到已报商品页签后重试。');
  }
  async confirmLiveChannel(page){
    const state=await this.listState(page);
    if(state.channel.selected)return;
    if(!state.channel.found)throw Error('未找到报名筛选区的“淘宝直播”频道按钮，已停止；不会点击商品卡片中的同名文字。');
    const frame=await this.filterFrame(page);
    await frame.locator('[data-nestle-live-channel="true"]').click();
    const end=Date.now()+10000;
    while(Date.now()<end){this.check();if((await this.listState(page)).channel.selected)return;await delay(200);}
    throw Error('无法确认已选中“淘宝直播”，已停止采集。请手动进入 已报管理 → 已报商品 → 淘宝直播 后重试。');
  }
  async clickNavigation(page,label){
    const end=Date.now()+10000;
    while(Date.now()<end){
      this.check();const frame=await this.findFrame(page,f=>f.evaluate(markNavigation,label));
      if(frame){await frame.locator('[data-nestle-navigation="true"]').click();this.log('已点击导航：'+label);return;}
      await delay(200);
    }
    throw Error('未能唯一定位导航“'+label+'”，已停止；请检查千牛页面加载或登录状态。');
  }
  async navigationFrame(page,label){return this.findFrame(page,f=>f.evaluate(markNavigation,label));}
  async waitNavigationPage(page,label,before,{list=false}={}){
    const end=Date.now()+15000;
    while(Date.now()<end){
      this.check();
      const candidates=[page,...(this.context?.pages()||[]).filter(p=>p!==page&&!before.has(p)&&!p.isClosed()&&trusted(p.url()))];
      for(const candidate of candidates){
        if(list?await this.filterFrame(candidate):await this.navigationFrame(candidate,label))return candidate;
      }
      await delay(200);
    }
    throw Error('自动导航等待“'+label+'”超时，已停止；请检查后台是否加载完成或需要重新登录。');
  }
  async navigateToLiveList(page){
    const state=await this.listState(page);
    // Reuse only when the channel is selected AND the tab strip (when
    // recognizable) shows 已报商品 active — 已报活动 passes the old check too.
    if(state.channel.selected&&!(state.tab.found&&!state.tab.active)){this.log('复用已核验的淘宝直播已报商品页面。');return page;}
    const before=new Set(this.context?.pages()||[page]);
    if(!await this.navigationFrame(page,'已报管理')&&!await this.navigationFrame(page,'已报商品')){
      if(!await this.navigationFrame(page,'活动报名')){
        await this.clickNavigation(page,'营销');
        page=await this.waitNavigationPage(page,'活动报名',before);
      }
      await this.clickNavigation(page,'活动报名');
      page=await this.waitNavigationPage(page,'已报管理',before);
    }
    if(await this.navigationFrame(page,'已报管理')){
      await this.clickNavigation(page,'已报管理');
      page=await this.waitNavigationPage(page,'已报商品',before);
    }
    await this.clickNavigation(page,'已报商品');
    page=await this.waitNavigationPage(page,'已报商品筛选区',before,{list:true});
    await this.confirmLiveChannel(page);
    await this.assertLiveChannel(page);
    this.log('目标页面已核验：营销 → 活动报名 → 已报管理 → 已报商品 → 淘宝直播');
    return page;
  }
  async ensureList(){
    const pages=await this.pages();
    const ordered=[...pages].sort((a,b)=>Number(b.url().includes('/starb/tmc-next/sale/seller/homepage.htm'))-Number(a.url().includes('/starb/tmc-next/sale/seller/homepage.htm')));
    if(!ordered.length)throw Error('没有后台页面，请先打开浏览器并登录');
    let page;
    for(const candidate of ordered){
      if((await this.listState(candidate)).channel.selected){page=candidate;break;}
    }
    if(!page){
      for(const candidate of ordered){
        if(await this.navigationFrame(candidate,'已报商品')||
           await this.navigationFrame(candidate,'已报管理')||
           await this.navigationFrame(candidate,'活动报名')||
           await this.navigationFrame(candidate,'营销')){
          page=candidate;
          break;
        }
      }
    }
    page??=ordered[0];
    await dismissNotifications(page);
    const drawer=await this.findFrame(page,async f=>!!await visible(f.locator('.next-drawer-close,.ant-drawer-close,[aria-label="Close"],[aria-label="关闭"]')));
    if(drawer){const close=await visible(drawer.locator('.next-drawer-close,.ant-drawer-close,[aria-label="Close"],[aria-label="关闭"]'));await close.click();}
    return this.navigateToLiveList(page);
  }
  async selectStatus(page,status){
    this.listCache=null;
    if(!statuses.includes(status))throw Error('不支持的报名状态');
    const started=Date.now();
    await dismissNotifications(page);
    await this.confirmLiveChannel(page);
    const frame=await this.filterFrame(page);if(!frame)throw Error('当前不是已报商品列表');
    if(this.dateRange){
      this.log(`${status}：正在设置报名时间 ${this.dateRange.start} 至 ${this.dateRange.end}`);
      try{await setDateRange(frame,this.dateRange);}catch(e){throw Error(`${status}：设置报名时间失败；${e.message}`);}
    }
    const selects=frame.locator('select');let native=false;
    for(let i=0;i<await selects.count();i++){
      const select=selects.nth(i);if(!await select.isVisible())continue;
      const labels=await select.locator('option').allTextContents();const label=labels.find(t=>normalize(t)===normalize(status));
      if(label){await select.selectOption({label});native=true;break;}
    }
    if(!native){
      const label=await visible(frame.getByText('商品报名状态',{exact:true}));
      const trigger=await label.evaluateHandle(e=>{let p=e;for(let i=0;i<5&&p;i++,p=p.parentElement){const r=p.getBoundingClientRect();if(r.width>180&&r.width<650&&r.height>25&&r.height<130)return p;}return e.parentElement;});
      await trigger.asElement().click();await trigger.dispose();
      let option=null;for(let i=0;i<20&&!option;i++){
        for(const f of page.frames()){
          option=await visible(f.getByRole('option',{name:textPattern(status)}));
          if(!option)option=await visible(f.locator('.next-menu-item,.ant-select-item-option,li').filter({hasText:textPattern(status)}),true);
          if(!option)option=await visible(f.getByText(textPattern(status)),true);
          if(option)break;
        }
        if(!option)await delay(150);
      }
      if(!option)throw Error(`状态列表未找到“${status}”`);await option.click();
    }
    const search=await visible(frame.getByRole('button',{name:'搜索',exact:true}))||await visible(frame.getByText('搜索',{exact:true}));
    if(!search)throw Error('找不到列表搜索按钮');
    if(this.dateRange)await assertDateRange(frame,this.dateRange);
    this.currentStatus=status;this.log(`${status}：正在搜索列表`);await this.queryAction(page,async()=>{try{await search.click();}catch(e){throw Error(`${status}：点击“搜索”失败；${e.message}`);}});
    if(this.dateRange)await assertDateRange(frame,this.dateRange);
    await this.waitList(page,status);
    this.log(`${status}：切换状态并等到列表稳定共 ${((Date.now()-started)/1000).toFixed(1)} 秒。`);
  }
  async queryAction(page,action){
    this.listCache=null;
    const started=Date.now();
    const isQuery=url=>{try{const u=new URL(url);return u.hostname==='sale.taobao.com'&&u.pathname==='/domain/item/query.json';}catch{return false;}};
    // 25s of silence on a click that usually answers in ~1.5s reads as "stuck
    // on this page". Fail at 8s, click once more, and only then report.
    let response,lastError;
    for(let attempt=0;attempt<2&&!response;attempt++){
      const requests=new WeakSet(),track=request=>{if(isQuery(request.url())&&['xhr','fetch'].includes(request.resourceType())&&request.method()!=='OPTIONS')requests.add(request);};
      page.on('request',track);
      const waiting=page.waitForResponse(r=>isQuery(r.url())&&requests.has(r.request()),{timeout:8000});
      // Attach rejection handling immediately, even when clicking fails.
      waiting.catch(()=>{});
      try{
        await action();
        response=await waiting;
      }catch(e){
        lastError=e;
        if(attempt===0&&/后台列表请求超时/.test(e.message))this.log(`${this.currentStatus||'列表'}：点击后 8 秒未收到列表接口响应，重试一次。`);
      }finally{page.off('request',track);}
    }
    if(!response){
      // Only a silent interface gets the retry wording; a thrown click error
      // keeps its own message so the real cause is not hidden.
      const message=lastError?.message||'后台列表请求超时';
      throw Error(/后台列表请求超时/.test(message)?message+'；已重试一次仍未收到列表接口，本页已完成的结果保留。':message);
    }
    if(!response.ok())throw Error('后台列表接口返回 '+response.status());await response.finished();
    const payload=await response.json(),data=payload?.data;
    if(payload.success!==true||!Array.isArray(data?.data)||!Number.isInteger(data.total)||typeof data.hasNext!=='boolean')throw Error('后台列表接口结构或登录状态异常，未读取旧列表。');
    this.lastQuery={total:data.total,hasNext:data.hasNext,page:data.page,count:data.data.length,models:data.data};
    this.log(`${this.currentStatus||'列表'}：接口总数 ${data.total}，本页 ${data.data.length} 条，${data.hasNext?'还有下一页':'已到最后一页'}（接口耗时 ${((Date.now()-started)/1000).toFixed(1)} 秒）。`);
  }
  async waitList(page,status=this.currentStatus){
    const end=Date.now()+20000;let signature='',stable=0;const started=Date.now();
    // A second identical sample is enough: sameCount already requires the DOM
    // to match this query's count, so the extra repeat only added ~0.4s per
    // list. An interface-confirmed empty page needs no repeat at all.
    const need=(this.lastQuery?.count===0&&this.lastQuery?.total===0)?0:1;
    while(Date.now()<end){this.check();const f=await this.filterFrame(page);if(f){
      const spinner=await visible(f.locator('.next-loading-active,.ant-spin-spinning,[aria-busy=true]'));
      const data=await f.evaluate(discoverList);
      data.total=this.lastQuery?.total??data.total;
      if(this.lastQuery?.count===0&&this.lastQuery?.total===0)data.empty=true;
      const sameCount=!this.lastQuery||data.entries.length+(data.unsupported?.length||0)===this.lastQuery.count;
      const scoped=scopeList(data,this.lastQuery,status);
      if(!spinner&&scoped&&sameCount&&(data.entries.length||data.unsupported?.length||data.empty)){
        const next=JSON.stringify(scoped.scanKeys);stable=next===signature?stable+1:0;signature=next;if(stable>=need){if(scoped.locallyFiltered)this.log(`${status}：后台返回混合状态，已核对本页商品标识并按目标状态筛选，将继续检查后续分页。`);if(Date.now()-started>1500)this.log(`${status}：列表稳定等待 ${((Date.now()-started)/1000).toFixed(1)} 秒。`);return {frame:f,...scoped};}
      }
    }await delay(200);}
    throw Error(`“${status}”列表与本次接口返回的商品或状态未能对应，已停止以防核查错商品；可继续重试。`);
  }
  async pageData(page){
    this.listCache=null;
    await this.assertLiveChannel(page);
    const frame=await this.filterFrame(page);
    if(!frame)throw Error('已离开商品列表');
    if(this.dateRange)await assertDateRange(frame,this.dateRange);
    const data=await frame.evaluate(discoverList);
    const query=this.lastQuery;
    if(query){
      data.total=query.total;
      if(query.count===0&&query.total===0)data.empty=true;
    }
    const scoped=scopeList(data,query,this.currentStatus);
    if(!scoped)throw Error('列表与本次接口返回不一致，已停止以防核查错商品');
    const result={frame,...scoped};
    if(query?.models.length&&query.models.every(model=>model.itemId&&model.juId)){
      this.listCache={page,url:page.url(),query,status:this.currentStatus,result};
    }
    return result;
  }
  async cachedEntry(page,key){
    const cache=this.listCache;
    if(!cache||cache.page!==page||cache.url!==page.url()
      ||cache.query!==this.lastQuery||cache.status!==this.currentStatus)return null;
    const {frame,entries}=cache.result;
    const entry=entries.find(item=>item.key===key);
    if(!entry||!page.frames().includes(frame))return null;
    try{
      return await frame.evaluate(discoverList,entry)?{frame,entry}:null;
    }catch{
      return null;
    }
  }
  async nextPage(page){
    const before=await this.pageData(page);const f=before.frame;
    if(this.lastQuery?.hasNext===false)return false;
    const itemList=f.locator('.activity-item-list:visible').last();
    const scope=await itemList.count()?itemList:f;
    const locators=[scope.getByRole('button',{name:/下一页|next page/i}),scope.locator('[title="下一页"],[aria-label="下一页"],.next-pagination-item.next-next,.next-pagination-next,.ant-pagination-next')];
    let next;for(const locator of locators){next=await visible(locator);if(next)break;}
    if(!next){if(this.lastQuery?.hasNext)throw Error('接口提示还有下一页，但未找到分页按钮；已停止，未标记全量完成。');if(before.empty||Number.isFinite(before.total)&&before.total<=before.entries.length)return false;throw Error('未识别分页终点，停止并标记未完成，避免漏页。');}
    const disabled=await next.evaluate(e=>!!(e.disabled||e.getAttribute('aria-disabled')==='true'||/disabled/.test(String(e.className))||e.closest('[aria-disabled=true],.disabled,.next-disabled,.ant-pagination-disabled')));
    if(disabled){if(this.lastQuery?.hasNext)throw Error('接口提示还有下一页，但分页按钮不可用；复查未完成。');return false;}
    await this.queryAction(page,()=>next.click());const end=Date.now()+15000;
    while(Date.now()<end){const after=await this.waitList(page);if(JSON.stringify(after.scanKeys||after.entries.map(e=>e.key))!==JSON.stringify(before.scanKeys||before.entries.map(e=>e.key)))return true;await delay(200);}
    throw Error('点击下一页后商品列表未变化，已停止，避免重复扫描。');
  }
  async readAllSpecs(frame){
    const records=new Map();let conflicts=false;
    const initial=await frame.evaluate(readPriceTable);
    const invalid='报名规格资料不完整，未能核实每种规格的闪降活动价。';
    if(initial.incomplete||!initial.expectedCount||!initial.rows.length)throw Error(invalid);
    const targets=await frame.evaluate(()=>{
      const headers=[...document.querySelectorAll('th,td,div,span')].filter(e=>(e.innerText||'').replace(/\s/g,'')==='规格'&&e.getClientRects().length).sort((a,b)=>a.getBoundingClientRect().width-b.getBoundingClientRect().width);const left=headers[0]?.getBoundingClientRect().left??0;
      return [...document.querySelectorAll('*')].filter(e=>e.scrollHeight>e.clientHeight+8&&e.clientHeight>70&&/auto|scroll/.test(getComputedStyle(e).overflowY)&&e.getBoundingClientRect().right>left+250&&e.getBoundingClientRect().left>=left-50).map((e,i)=>{e.setAttribute('data-nestle-scroll',String(i));return {id:String(i),top:e.scrollTop};});
    });
    const collect=found=>{
      if(found.incomplete||found.expectedCount!==initial.expectedCount)throw Error(invalid);
      for(const row of found.rows){
        const key=row.skuId||row.spec;
        const old=records.get(key);
        if(old&&(String(old.price)!==String(row.price)||old.spec!==row.spec))conflicts=true;
        records.set(key,row);
      }
      return found;
    };
    let found=collect(initial);
    try{
      for(const target of targets){
        const scroll=frame.locator(`[data-nestle-scroll="${target.id}"]`);let stable=0,lastHeight=0,done=false;
        for(let i=0;i<160;i++){
          this.check();const position=await scroll.evaluate(e=>{e.scrollTop+=Math.max(e.clientHeight-100,160);return {bottom:e.scrollTop+e.clientHeight>=e.scrollHeight-3,height:e.scrollHeight};});
          await delay(160);found=collect(await frame.evaluate(readPriceTable));
          stable=position.bottom&&position.height===lastHeight?stable+1:0;lastHeight=position.height;if(stable>=2){done=true;break;}
        }
        if(!done)throw Error('规格滚动未到稳定终点，当前商品未标记完成。');
      }
    }finally{for(const target of targets)await frame.locator(`[data-nestle-scroll="${target.id}"]`).evaluate((e,top)=>e.scrollTop=top,target.top).catch(()=>{});}
    if(conflicts)throw Error('同规格出现冲突价格或采集期间价格变化，需要重新检查。');
    if(records.size!==initial.expectedCount)throw Error(invalid);
    return {...found,rows:[...records.values()]};
  }
  async captureDetail(page,entry,since){
    // The 2026-11-12 2.1.4.5 log shows the first attempt failing on a stale
    // card after 6s and the retry succeeding in ~2s, so a long first attempt is
    // pure idle time. Cap it at 8s and keep the 6s wrong-card give-up.
    const end=Date.now()+8000;let frame,chosen=null,single=null,cardSwitched=false,mismatchSince=0;
    this.onActivity(entry,'读取报名规格');
    this.log(`${entry.productId} / ${entry.marketingId}：开始读取详情。`);
    while(Date.now()<end){
      this.check();
      const official=await this.findFrame(page,async f=>f.evaluate(()=>{
        // textContent prefilter: a superset of innerText, without forcing layout.
        const source=document.body.textContent||'';
        if(!source.includes('玩法设置'))return false;
        const text=document.body.innerText||'';
        return !text.includes('闪降活动价')&&text.includes('玩法设置')&&/天猫双11巅峰价|现货活动价|秒杀活动价/.test(text);
      }));
      if(official)throw Error('频道校验失败：打开的是官方大促商品编辑，已停止读取并返回列表；未采集其价格。');
      if((this.network.blockedCount||0)>(entry.readGuardMark||0))throw Error('详情页面尝试初始化报名，已拦截；该记录未取得只读报名价。');
      chosen=null;
      await this.findFrame(page,async f=>{const meta=await f.evaluate(selectedProduct);if(meta){chosen=meta;return true;}return false;});
      if(!chosen||chosen.productId!==entry.productId||chosen.marketingId!==entry.marketingId){
        // Only a *different* visible card starts the give-up timer: no card at
        // all usually means the detail is still rendering.
        if(chosen&&!mismatchSince)mismatchSince=Date.now();
        if(!cardSwitched){
          const target=await this.findFrame(page,f=>f.evaluate(markDetailProduct,{productId:entry.productId,marketingId:entry.marketingId}));
          if(target){await target.locator('[data-nestle-detail-product="true"]').scrollIntoViewIfNeeded().catch(()=>{});await target.locator('[data-nestle-detail-product="true"]').click();cardSwitched=true;this.log(`${entry.productId}：已按商品ID和营销ID切换详情卡片。`);}
        }
        if(mismatchSince&&Date.now()-mismatchSince>6000){
          let why='';
          try{await this.findFrame(page,async f=>{const r=await f.evaluate(detailCardDiagnostic,{productId:entry.productId,marketingId:entry.marketingId});if(r){why=r;return true;}return false;});}catch{}
          throw Error('未取得目标商品 '+entry.productId+' 的报名规格；详情卡片一直显示 '+(chosen?chosen.productId+'/'+chosen.marketingId:'其他商品')+'，未切换到目标商品'+(why?'（'+why+'）':'')+'。已保留成功结果，本件可重试。');
        }
        await delay(200);continue;
      }
      if(chosen?.productId===entry.productId&&chosen?.marketingId===entry.marketingId){
        const commission=await this.findFrame(page,async f=>f.evaluate(()=>{
          const source=document.body.textContent||'';
          if(!source.includes('请谨慎设置佣金'))return false;
          const text=document.body.innerText||'';
          return text.includes('请谨慎设置佣金')&&text.includes('商品发布后，佣金仅可上调')&&!text.includes('闪降活动价');
        }));
        if(commission){this.log(`${entry.productId}：佣金报名，没有闪降活动价，不适用本次价格核对。`);return {rows:[],meta:entry,url:page.url(),notApplicable:'佣金报名页面，仅设置佣金，无闪降活动价'};}
      }
      const responses=await this.network.forPage(page,since,{productId:entry.productId});
      for(const snapshot of [...responses].reverse()){
        const rows=knownJuRows(snapshot,entry.productId,entry.marketingId);
        if(rows){this.log(`${entry.productId}：${rows.length} 个规格，已验证JSON接口取价。`);return {rows,meta:entry,url:page.url(),expectedCount:snapshot.ju.skus.length||1,expectedIds:snapshot.ju.skus.map(s=>String(s.skuId)),json:{endpoint:snapshot.endpoint,priceKey:rows[0].singleSku?'itemApply.price':'skuApplyInfoList.price',unit:'元'}};}
      }
      frame=await this.findFrame(page,async f=>{const data=await f.evaluate(readPriceTable);return data.incomplete||data.rows.length>0;});if(frame)break;
      for(const f of page.frames())if(/\/playTool3\.htm/.test(f.url())){single=await f.evaluate(readSinglePrice).catch(()=>null);if(single){frame=f;break;}}
      if(single)break;await delay(200);
    }
    if(!frame){const snapshots=await this.network.forPage(page,since,{productId:entry.productId});this.log(`${entry.productId}：详情诊断：${page.frames().length} 个页面框架，${snapshots.filter(s=>s.ju).length} 个报名详情响应，${snapshots.filter(s=>s.ju?.itemId===entry.productId).length} 个响应商品ID相符；${chosen?'可见卡片 '+chosen.productId+'/'+chosen.marketingId:'未识别可见商品卡片'}。`);}
    if(!frame)throw Error('未取得目标商品 '+entry.productId+' 的报名规格；'+(chosen?'当前详情商品ID '+chosen.productId+'，营销ID '+chosen.marketingId:'未识别到同时包含商品ID和营销ID的可见详情卡片')+'。已保留成功结果，本件可重试。');
    const data=single?{expectedCount:1,rows:[{...single,spec:chosen?.name||entry.productName||'单规格商品（名称待确认）',skuId:''}],selected:''}:await this.readAllSpecs(frame);
    const selectedId=data.selected.match(/商品\s*ID\s*[:：]\s*(\d+)/i)?.[1];
    if(selectedId&&selectedId!==entry.productId)throw Error('详情商品ID与列表不一致，已停止该商品核价。');
    const snapshots=await this.network.forPage(page,since,{productId:entry.productId});
    const identified=snapshots.filter(s=>s.ju?.itemId).sort((a,b)=>a.id-b.id).at(-1);
    const mismatchedResponse=identified&&(identified.ju.itemId!==entry.productId||
      identified.ju.marketingId&&identified.ju.marketingId!==entry.marketingId);
    if(mismatchedResponse){
      const current=await frame.evaluate(selectedProduct);
      if(current?.productId!==entry.productId||current?.marketingId!==entry.marketingId)
        throw Error('报名接口商品ID不一致，且规格表所在页面无法核对商品ID和营销ID。');
      this.log(`${entry.productId}：忽略其他商品的接口响应，使用同一详情页面核对双ID后的闪降活动价。`);
    }
    const source=snapshots.find(s=>s.ju?.itemId===entry.productId&&s.ju.marketingId===entry.marketingId);
    if(source&&(source.ju.skus.length||source.ju.applied.length)){
      // A malformed or partial detail response must not silently downgrade to a smaller DOM sample.
      throw Error('报名接口规格清单不完整，无法核实每种规格的闪降活动价。');
    }
    return {rows:data.rows,meta:entry,expectedCount:data.expectedCount,expectedIds:[]};
  }
  async collectEntry(page,entry,status,pageIndex){
    const started=Date.now();const attempts=[];
    // Keep each attempt's stages: the retry used to overwrite the timed first
    // attempt, so the log hid where the first attempt actually spent its time.
    const once=async()=>{try{return await this.collectEntryOnce(page,entry,status,pageIndex);}finally{attempts.push((this.lastStages||[]).slice());}};
    try{return await once();}
    catch(e){
      if(this.shouldStop()||/返回列表失败|初始化报名|标识校验失败/.test(e.message)||!/未加载商品规格|未取得目标商品|页面已切换|Cannot find context/.test(e.message))throw e;
      this.log(`${entry.productId}：详情未就绪（${e.message}）；重新核对商品标识后只读重试一次。`);
      return await once();
    }finally{
      const stages=attempts.map((s,i)=>`第${i+1}次：${s.length?s.join('，'):'未完成'}`).join('；');
      this.log(`${entry.productId}：本件耗时 ${((Date.now()-started)/1000).toFixed(1)} 秒${stages?'（'+stages+'）':''}。`);
    }
  }
  async restoreList(page,entry,status,pageIndex,listUrl){
    this.onActivity(entry,'返回商品列表');
    const started=Date.now();
    const waitRow=async ms=>{
      const end=Date.now()+ms;
      while(Date.now()<end){
        if(await this.filterFrame(page)){
          if(await this.cachedEntry(page,entry.key))return true;
          try{const after=await this.pageData(page);if(after.entries.some(e=>e.key===entry.key))return true;}catch{}
        }
        await delay(200);
      }
      return false;
    };
    const sameListPath=()=>{try{return new URL(page.url()).pathname===new URL(listUrl).pathname;}catch{return page.url()===listUrl;}};
    const done=label=>{this.log(`${entry.productId}：${label}（${((Date.now()-started)/1000).toFixed(1)} 秒）。`);return;};
    if(!sameListPath()){
      // The detail replaced the list document. One history step back returns to
      // the list with its filter, page and search response intact, instead of a
      // full reload + navigate + search + re-paginate for every product.
      try{await page.goBack();}catch(e){this.log(`${entry.productId}：返回上一步失败：${e.message}`);}
      if(await waitRow(5000))return done('已返回上一步恢复列表');
    }else{
      // Same document: the detail is an overlay, so closing it is enough.
      let closed=false;
      try{
        const frame=await this.findFrame(page,async f=>!!await visible(f.locator(detailCloseSelector)));
        if(frame){
          const close=await visible(frame.locator(detailCloseSelector));
          await close.click();closed=true;
          // The list row behind the overlay is already visible, so waitRow would
          // report success while the overlay is still open. Wait for the overlay
          // to actually disappear, otherwise the next 编辑商品 click is swallowed
          // by it and the whole detail read has to be retried.
          const goneEnd=Date.now()+1500;
          while(Date.now()<goneEnd&&await this.findFrame(page,async f=>!!await visible(f.locator(detailCloseSelector))))await delay(100);
        }
      }catch(e){this.log(`${entry.productId}：关闭详情未恢复列表：${e.message}`);}
      if(await waitRow(closed?4000:1200))return done('关闭详情后恢复列表');
      // The overlay pattern may be a same-document route change: step back once.
      try{await page.goBack();}catch(e){}
      if(await waitRow(3000))return done('已返回上一步恢复列表');
    }
    this.log(`${entry.productId}：关闭详情后 ${((Date.now()-started)/1000).toFixed(1)} 秒仍未回到列表，重新加载原列表，恢复 ${status} 第 ${pageIndex+1} 页。`);
    this.listCache=null;
    await page.goto(listUrl,{waitUntil:'domcontentloaded',timeout:35000});
    const end=Date.now()+15000;
    while(Date.now()<end&&!await this.filterFrame(page))await delay(200);
    const restoredPage=await this.navigateToLiveList(page);if(restoredPage!==page)throw Error('恢复列表时后台打开了新标签页，请续查以重新连接，未使用旧页面。');await this.selectStatus(page,status);
    for(let i=0;i<pageIndex;i++)if(!await this.nextPage(page))throw Error('恢复列表分页失败');
    const restored=await this.pageData(page);
    if(!restored.entries.some(e=>e.key===entry.key))throw Error('恢复后商品不在原分页，已停止以防漏采');
  }
  async collectEntryOnce(page,entry,status,pageIndex){
    this.check();const stageStart=Date.now();let stageTime=stageStart;const stages=[];
    // One summary line per product instead of five timed lines: the log is
    // capped at 200 entries, so per-stage lines pushed real errors out.
    const trace=label=>{const now=Date.now();stages.push(label+' '+((now-stageTime)/1000).toFixed(2)+'秒');stageTime=now;};
    this.lastStages=stages;this.onActivity(entry,'核验列表和目标商品');const listUrl=page.url(),before=new Set(this.context.pages()),since=this.network.mark(),readGuardMark=this.network.blockedCount||0;
    let target=await this.cachedEntry(page,entry.key);
    if(!target){
      const current=await this.pageData(page);
      const actual=current.entries.find(e=>e.key===entry.key);
      if(!actual)throw Error('待采集商品已不在当前页，请重新扫描');
      target={frame:current.frame,entry:actual};
    }
    const {frame,entry:actual}=target;
    if(!isLiveEntry(actual))throw Error('淘宝直播频道校验失败：该记录的活动信息未标明淘宝直播，未打开详情。');
    trace('列表核验');const element=frame.locator(actual.selector);
    let detail=page,output,problem;
    const tabMark=await this.context.tabsMark?.()||null;
    const openedDrawer=()=>this.findFrame(page,async f=>f.evaluate(()=>!!document.querySelector('.next-drawer,.ant-drawer,[class*=drawer] iframe')||!!document.querySelector('.selected')));
    const closeDetail=async()=>{
      let frame=null;
      try{frame=await this.findFrame(page,async f=>!!await visible(f.locator(detailCloseSelector)));}catch{}
      if(!frame)return false;
      const close=await visible(frame.locator(detailCloseSelector)).catch(()=>null);
      if(!close)return false;
      await close.click().catch(()=>{});await delay(300);return true;
    };
    const waitOpened=async(turns,{drawer=true}={})=>{
      for(let i=0;i<turns;i++){
        // The tab may exist before our async attach finished, so ask the tab
        // list instead of only looking at already-connected pages.
        const popup=tabMark?await this.context.openedSince?.(tabMark):null;
        if(popup)return popup;
        const attached=this.context.pages().find(p=>!before.has(p));if(attached)return attached;
        if(drawer&&await openedDrawer())return page;
        await delay(200);
      }
      return null;
    };
    try{
      this.onActivity(entry,'打开目标商品');
      // An overlay left over from the previous item swallows the click; the
      // list row underneath still looks clickable.
      if(await closeDetail())this.log(`${entry.productId}：已先关闭残留的详情浮层。`);
      // Prefer opening the detail in its own tab: the list keeps its filter,
      // pagination and scroll, so returning costs nothing. The probe is only
      // ~3 turns; captureDetail polls for the detail itself, so waiting here
      // longer (15 turns was ~15s in the 2.1.4.5 log) only delays the read.
      let opened=null;
      if(this.ctrlOpen!==false){
        await clickListEntry(page,element,{modifiers:2});trace('点击编辑商品（新标签）');
        opened=await waitOpened(3);
        if(!opened){
          this.ctrlFails=(this.ctrlFails||0)+1;
          if(this.ctrlFails>=2)this.ctrlOpen=false;
          const closed=tabMark?await this.context.closeOpenedSince?.(tabMark):0;
          this.log(`${entry.productId}：“编辑商品”未在新标签打开，本次改为当前页打开${closed?'，已清理 '+closed+' 个未连接标签':''}；后续${this.ctrlOpen===false?'不再尝试新标签':'仍会先试新标签'}。`);
        }
      }
      if(!opened){
        await clickListEntry(page,element,{modifiers:0});trace('点击编辑商品');
        // A same-tab detail opens without a new tab and often without a drawer
        // marker, so do not keep polling here; read the page (which polls) now.
        opened=await waitOpened(3,{drawer:false})||page;
      }
      if(opened&&opened!==page){detail=opened;await detail.command('Page.bringToFront').catch(()=>{});}
      trace('详情打开等待');output=await this.captureDetail(detail,{...entry,status,readGuardMark},since);trace('详情读取');
    }catch(e){problem=e;}
    try{
      if(detail!==page)await detail.close();
      else await this.restoreList(page,entry,status,pageIndex,listUrl);trace('返回列表');
    }catch(e){throw Error(`${problem?problem.message+'；':''}返回列表失败：${e.message}`);}
    if(problem)throw problem;return output;
  }
}

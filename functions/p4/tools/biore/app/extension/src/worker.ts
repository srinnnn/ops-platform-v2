const BASE='http://127.0.0.1:19112/api/v1';
import {giftRead,collectGiftExports} from './gifts';
import {sellerPriceRead,collectSellerPrice} from './prices';
import {omsRead,collectOms,prepareOms} from './oms';
const VERSION='0.5.24';
type Job={run:{id:string;sequence:number;status:string;observations:any[];auto_collection?:string};plan:{shop_name:string;buyer_scene:string;buyer_scene_confirmed?:boolean;price_label:string;price_source?:string;gift_channel_mode?:string;entries:any[];modules:string[];phase_start?:string;phase_end?:string}};
const allowed=['detail.tmall.com','qn.taobao.com','myseller.taobao.com','shell.mkt.taobao.com'];
async function state():Promise<{token?:string;installationId:string;scope:string}>{const raw=await chrome.storage.local.get(['token','installationId','scope']);const installationId=typeof raw.installationId==='string'?raw.installationId:crypto.randomUUID();if(!raw.installationId)await chrome.storage.local.set({installationId});return {installationId,scope:typeof raw.scope==='string'?raw.scope:'combined',token:typeof raw.token==='string'?raw.token:undefined};}
async function request(path:string,token:string,method='GET',data?:unknown){const r=await fetch(BASE+path,{method,headers:{Authorization:`Bearer ${token}`,...(data?{'Content-Type':'application/json'}:{})},body:data?JSON.stringify(data):undefined});const out=await r.json();if(!r.ok)throw Object.assign(Error(out.detail||`本地服务 ${r.status}`),{status:r.status});return out;}
async function reportEvent(job:Job,token:string,action:string,message:string){await request(`/collector/${job.run.id}/event`,token,'POST',{action,message});}
function pageRead(){
  // DOM text is bounded and local. No Cookie, localStorage, password, or full HTML leaves Chrome.
  const visible=(e:Element)=>{const style=getComputedStyle(e);return style.display!=='none'&&style.visibility!=='hidden'&&!!(e as HTMLElement).getClientRects().length;};
  const texts=Array.from(document.querySelectorAll('body *')).filter(e=>e.children.length===0&&visible(e)).map(e=>(e.textContent||'').trim()).filter(Boolean).slice(0,4000);
  const candidates=Array.from(document.querySelectorAll('[class*="price" i],[data-testid*="price" i],[aria-label*="价格"],strong')).filter(visible).map(e=>({text:(e.textContent||'').trim().slice(0,160),near:(e.parentElement?.textContent||'').trim().slice(0,240)})).filter(x=>x.text&&x.text.length<160).slice(0,120);
  const selectSku=Array.from(document.querySelectorAll('[aria-selected="true"],[class*="selected" i],[class*="active" i]')).filter(visible).map(e=>({text:(e.textContent||'').trim().slice(0,100),sku:(e.getAttribute('data-sku-id')||e.getAttribute('data-skuid')||''),vid:e.getAttribute('data-vid'),name:e.querySelector('[class*="valueItemText"]')?.getAttribute('title')||null})).filter(x=>x.text||x.sku).slice(0,70);
  const inputs=Array.from(document.querySelectorAll('input')).filter(visible).map(e=>({type:e.type,value:e.type==='password'?'':e.value,placeholder:e.placeholder,className:e.className})).filter(x=>x.type==='number'||/数量/.test(x.placeholder)||String(x.className).includes('countValue')).slice(0,10);
  const model=(window as any).__ICE_APP_CONTEXT__?.loaderData?.home?.data?.res;
  const skuBase=model?.skuBase;
  const selectedPaths=(skuBase?.props||[]).map((p:any)=>({pid:String(p.pid),selected:(p.values||[]).filter((v:any)=>v.selected===true).map((v:any)=>({vid:String(v.vid),name:String(v.name)}))}));
  const skuMap=(skuBase?.skus||[]).map((s:any)=>({skuId:String(s.skuId),propPath:String(s.propPath)}));
  return {url:location.href,title:document.title,text:texts.join(' ').slice(0,14000),candidates,selected:selectSku,inputs,
    model:{sellerName:String(model?.seller?.shopName||''),selectedPaths,skuMap}};
}
function couponPageRead(){
  const pane=[...document.querySelectorAll('[role="tabpanel"]')].find(e=>!!e.querySelector('input[placeholder="商品ID"]')&&!!e.getClientRects().length);
  if(!pane)return {error:'未找到当前优惠券管理列表'};
  const input=pane.querySelector('input[placeholder="商品ID"]') as HTMLInputElement;
  const next=pane.querySelector('button[aria-label*="下一页"]') as HTMLButtonElement|null;
  const label=next?.getAttribute('aria-label')||'';
  const page=Number(label.match(/当前第(\d+)页/)?.[1]||0);
  const rows=[...pane.querySelectorAll('table tbody tr')].map(row=>[...row.querySelectorAll('td')].map(cell=>(cell as HTMLElement).innerText.trim().replace(/\s+/g,' ')));
  const totalCount=Number(pane.textContent?.match(/共\s*(\d+)\s*项数据/)?.[1]??NaN);
  return {url:location.href,shopVisible:document.body.innerText.includes('碧柔官方旗舰店'),itemId:input.value.trim(),page,hasNext:next?!next.disabled:null,rows,totalCount};
}
function couponNext(){
  const pane=[...document.querySelectorAll('[role="tabpanel"]')].find(e=>!!e.querySelector('input[placeholder="商品ID"]')&&!!e.getClientRects().length);
  const next=pane?.querySelector('button[aria-label*="下一页"]') as HTMLButtonElement|null;
  if(!next||next.disabled)throw Error('分页已经结束或控件缺失');
  next.click();
  return true;
}
function couponSearch(){
  const pane=[...document.querySelectorAll('[role="tabpanel"]')].find(e=>!!e.querySelector('input[placeholder="商品ID"]')&&!!e.getClientRects().length);
  const search=[...(pane?.querySelectorAll('button')||[])].find(e=>e.textContent?.trim()==='搜索') as HTMLButtonElement|undefined;
  if(!search)throw Error('优惠券搜索控件缺失');
  search.click();
  return true;
}
type CouponQueryPage={query:{endpoint:string;method:string;body:{tagList:null;itemIds:string[];curPage:number;pageSize:number}};page:number;page_size:number;total:number;total_pages:number;has_next:boolean;received_at:string;coupons:any[];normalized_fields_sha256:string};
export async function sellerAccessCheck(itemId:string,serializeErrors=false):Promise<any>{
  try{
  if(!/^\d{5,30}$/.test(itemId))throw Error('卖家权限查询商品ID无效');
  const endpoint='https://shell.mkt.taobao.com/coupon/getActivities';
  const body={tagList:null,itemIds:[itemId],curPage:1,pageSize:10};
  const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),20000);
  try{
    const response=await fetch(endpoint,{method:'POST',credentials:'include',signal:controller.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    if(response.status===401||/https:\/\/(?:login|passport|loginmyseller|havanalogin)\./i.test(response.url||''))throw Error('LOGIN_REQUIRED');
    if(!response.ok)throw Error(`卖家权限只读查询失败：HTTP ${response.status}`);
    const result=await response.json();
    if(/NOT_LOGIN|NEED_LOGIN|SESSION_EXPIRED|SESSION_TIMEOUT|请先登录|未登录/i.test(String(result.msgCode||'')+' '+String(result.msgInfo||'')))throw Error('LOGIN_REQUIRED');
    if(result.success!==true)throw Error(`卖家查询权限无效（${String(result.msgCode||'UNKNOWN').slice(0,60)}）`);
    if(result.model?.curPage!==1||result.model?.pageSize!==10||!Array.isArray(result.model?.dataList))throw Error('卖家权限查询响应结构无法确认');
    return {success:true,query:{endpoint,method:'POST',body},received_at:new Date().toISOString()};
  }finally{clearTimeout(timer);}
  }catch(error){if(serializeErrors)return {collector_error:String(error).slice(0,1000)};throw error;}
}
export async function couponAccessCheck(itemId:string,curPage=1,serializeErrors=false):Promise<CouponQueryPage|{collector_error:string}>{
  try{
  // This function runs in the logged-in merchant page. Return only the allowlisted
  // configuration fields; the source DTO contains coupon tokens and URLs we must not retain.
  if(!/^\d{5,30}$/.test(itemId)||!Number.isSafeInteger(curPage)||curPage<1||curPage>100)throw Error('券查询范围或页码无效');
  const endpoint='https://shell.mkt.taobao.com/coupon/getActivities';
  const queryBody={tagList:null,itemIds:[itemId],curPage,pageSize:10};
  const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),20000);
  let response:Response;let body:any;
  try{response=await fetch(endpoint,{method:'POST',credentials:'include',signal:controller.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify(queryBody)});
    if(response.status===401||/https:\/\/(?:login|passport|loginmyseller|havanalogin)\./i.test(response.url||''))throw Error('LOGIN_REQUIRED');
    if(!response.ok)throw Error(`商家只读查询失败：HTTP ${response.status}`);
    body=await response.json();}
  finally{clearTimeout(timer);}
  if(/NOT_LOGIN|NEED_LOGIN|SESSION_EXPIRED|SESSION_TIMEOUT|请先登录|未登录/i.test(String(body.msgCode||'')+' '+String(body.msgInfo||'')))throw Error('LOGIN_REQUIRED');
  if(body.success!==true)throw Error(`商家只读查询被拒绝（${String(body.msgCode||'UNKNOWN').slice(0,60)}）：${String(body.msgInfo||'请检查商家账号登录与权限').slice(0,250)}`);
  const model=body.model;
  if(!model||!Array.isArray(model.dataList)||model.curPage!==curPage||model.pageSize!==10||!Number.isSafeInteger(model.totalCount)||model.totalCount<0||!Number.isSafeInteger(model.totalPage)||typeof model.hasNextPage!=='boolean')throw Error('只读查询分页元数据缺失或与请求不一致');
  const expectedPages=Math.ceil(model.totalCount/10);
  if((model.totalCount===0?![0,1].includes(model.totalPage):model.totalPage!==expectedPages)||model.totalPage>100||model.hasNextPage!==(curPage<expectedPages)||model.dataList.length!==Math.max(0,Math.min(10,model.totalCount-(curPage-1)*10)))throw Error('只读查询总数、页数或行数不一致');
  const money=(v:unknown)=>{if(typeof v!=='string'||!/^\d{1,12}(?:\.\d{1,2})?$/.test(v))throw Error('券金额字段无效或结构变化');return v;};
  const time=(v:unknown)=>{if(!Number.isSafeInteger(v)||Number(v)<=0||!Number.isFinite(new Date(Number(v)).getTime()))throw Error('券时间字段无效');return new Date(Number(v)).toISOString();};
  const coupons=model.dataList.map((x:any)=>{
    const id=x.feature?.activityId;
    if(typeof id!=='string'||!/^\d{6,30}$/.test(id)||String(x.templateCode)!==id)throw Error('券标识缺失或不一致');
    if(x.couponType!==1||x.subType!==0||x.feature?.toolId!=='86244001'||x.feature?.participateRange!=='1'||x.feature?.calculateLevel!=='2'||x.effectiveTimeMode!=='FIXED_START_END_TIME'||x.timeMode!=='0')throw Error('关联商品存在未适配的券玩法或相对有效期，不能自动比较');
    if(!Number.isSafeInteger(x.totalCount)||!Number.isSafeInteger(x.applyCount)||x.totalCount<0||x.applyCount<0||x.applyCount>x.totalCount)throw Error('券总量或已领数量无效');
    if(!x.statusDesc||typeof x.statusDesc.label!=='string'||!x.statusDesc.label.trim()||!['APPLING','FINISH'].includes(x.statusDesc.value))throw Error('券状态未识别，不能证明适用性');
    return {coupon_id:id,amount:money(x.amountYuan),threshold:money(x.startFeeYuan),claimed:x.applyCount,total:x.totalCount,status:x.statusDesc.label,
      claim_start:time(x.spreadStartTime),claim_end:time(x.spreadEndTime),use_start:time(x.startTime),use_end:time(x.endTime)};
  });
  const stable=(v:any):string=>Array.isArray(v)?'['+v.map(stable).join(',')+']':v!==null&&typeof v==='object'?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')+'}':JSON.stringify(v);
  const normalized_fields_sha256=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(stable(coupons))))].map(x=>x.toString(16).padStart(2,'0')).join('');
  return {query:{endpoint,method:'POST',body:queryBody},page:curPage,page_size:10,total:model.totalCount,total_pages:model.totalPage,has_next:model.hasNextPage,received_at:new Date().toISOString(),coupons,normalized_fields_sha256};
  }catch(error){if(serializeErrors)return {collector_error:String(error).slice(0,1000)};throw error;}
}
export async function enumerateCouponQueries(itemId:string,query:(page:number)=>Promise<CouponQueryPage>){
  const coupons:any[]=[];const receipts:any[]=[];const ids=new Set<string>();let total:number|undefined;
  for(let page=1;page<=100;page++){
    const result=await query(page);
    if(!result||result.page!==page||result.query?.body?.curPage!==page||result.query?.body?.itemIds?.length!==1||result.query.body.itemIds[0]!==itemId||result.query.body.pageSize!==10||result.query.body.tagList!==null||result.query.endpoint!=='https://shell.mkt.taobao.com/coupon/getActivities'||result.query.method!=='POST')throw Error('券查询响应与目标商品或页码不一致');
    if(total===undefined)total=result.total;
    if(result.total!==total)throw Error('分页期间券总数变化，请新建一轮复查');
    for(const coupon of result.coupons){if(ids.has(coupon.coupon_id))throw Error('分页出现重复券ID，不能证明完整');ids.add(coupon.coupon_id);coupons.push(coupon);}
    receipts.push({query:result.query,page:result.page,total:result.total,total_pages:result.total_pages,received_at:result.received_at,coupon_ids:result.coupons.map(x=>x.coupon_id),normalized_fields_sha256:result.normalized_fields_sha256});
    if(!result.has_next){if(coupons.length!==total)throw Error('券响应累计数量与总数不一致');return {coupons,total,pages:receipts.map(r=>r.page),query_receipts:receipts,captured_at:receipts[0].received_at};}
  }
  throw Error('券列表超过100页，停止并记录缺口');
}
export function parseCoupon(row:string[]){
  if(row.length<7)throw Error('优惠券列表列数变化');
  if(!row[2].includes('商品券'))throw Error('关联商品含非商品券，需人工确认适用范围');
  const id=row[1].match(/券ID\s*(\d{6,30})/);
  const discount=row[3].match(/满\s*(\d+(?:\.\d{1,2})?)\s*减\s*(\d+(?:\.\d{1,2})?)/);
  const quantity=row[4].match(/已领\s*总数\s*(\d+)\s*(\d+)/);
  const dates=[...row[6].matchAll(/(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/g)].map(m=>`${m[1]}T${m[2]}+08:00`);
  if(!id||!discount||!quantity||dates.length!==4)throw Error('券ID、面额、数量或时间字段不完整');
  return {coupon_id:id[1],threshold:discount[1],amount:discount[2],claimed:Number(quantity[1]),total:Number(quantity[2]),status:row[5],claim_start:dates[0],claim_end:dates[1],use_start:dates[2],use_end:dates[3]};
}
export function readPrice(snapshot:any,entry:any,plan:Job['plan'],sceneConfirmed:boolean){
  const url=new URL(snapshot.url);const querySku=url.searchParams.get('skuId')||url.searchParams.get('sku_id');
  const shopVisible=snapshot.model?.sellerName===plan.shop_name && snapshot.text.includes(plan.shop_name);
  const selectedPaths=snapshot.model?.selectedPaths||[];
  const selectedPath=selectedPaths.length===1&&selectedPaths[0].selected.length===1?`${selectedPaths[0].pid}:${selectedPaths[0].selected[0].vid}`:null;
  const selectedSku=snapshot.model?.skuMap?.filter((s:any)=>s.propPath===selectedPath);
  const selectedText=snapshot.selected.some((x:any)=>selectedPaths.some((p:any)=>p.selected.some((v:any)=>x.vid?x.vid===v.vid&&x.name===v.name:x.text===v.name)));
  const skuConfirmed=querySku===entry.sku_id && selectedSku?.length===1 && selectedSku[0].skuId===entry.sku_id && selectedText;
  const labels=snapshot.candidates.filter((x:any)=>x.near.includes(plan.price_label));
  const prices=new Set<string>();
  const escapedLabel=plan.price_label.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const labelledPrice=new RegExp(`${escapedLabel}\\s*[¥￥]\\s*(\\d+(?:\\.\\d{1,2})?)`,'g');
  for(const x of labels){for(const match of x.near.matchAll(labelledPrice))prices.add(match[1]);}
  const quantity=snapshot.inputs.find((x:any)=>String(x.className).includes('countValue')||/数量/.test(x.placeholder))?.value;
  const uncertain=/起价|价格区间|今晚\s*\d*\s*点?开卖|即将开卖|登录后|已售罄|无货/.test(snapshot.text);
  const value=prices.size===1?[...prices][0]:null;
  const reasons=[!shopVisible?'页面无法确认店铺':null,!skuConfirmed?'链接 SKU 与页面选中 SKU 无法同时确认':null,quantity===undefined?'购买数量无法确认':null,prices.size===0?'页面未提供指定价格标签及金额':prices.size>1?'价格标签下金额不唯一':null,uncertain?'页面包含起价、预热、登录或无货提示':null,!sceneConfirmed?'未确认同一个卖家账号及价格观察场景':null].filter(Boolean);
  return {complete:reasons.length===0,error:reasons.join('；')||null,data:{item_id:entry.item_id,sku_id:entry.sku_id,sku_selected:skuConfirmed,quantity:Number(quantity),label:plan.price_label,buyer_scene:plan.buyer_scene,operator_scene_confirmed:sceneConfirmed,price:value,price_kind:'observed_page',account_mode:'seller',phase_confirmed:!uncertain,is_range:uncertain,context:{title:snapshot.title,price_candidates:labels.map((x:any)=>x.near).slice(0,8),selected:snapshot.selected.slice(0,8),model_selected_sku:selectedSku?.[0]?.skuId,shop_visible:shopVisible}}};
}
async function capture(sceneConfirmed:boolean,targetTabId?:number){const s=await state();if(!s.token)throw Error('请先配对本地程序');const jobs:Job[]=await request('/collector/jobs',s.token);if(jobs.length!==1)throw Error(jobs.length?'同时存在多个运行任务，需先解决任务冲突':'没有运行中的复查任务');const job=jobs[0];
  const tab=targetTabId===undefined?(await chrome.tabs.query({active:true,currentWindow:true}))[0]:await chrome.tabs.get(targetTabId);if(!tab?.id||!tab.url)throw Error('没有可读的当前页面');const url=new URL(tab.url);if(!allowed.includes(url.hostname))throw Error('当前页面不在允许读取的站点内');
  await request(`/collector/${job.run.id}/heartbeat`,s.token,'POST',{version:VERSION,installation_id:s.installationId});
  await reportEvent(job,s.token,'COLLECTION_STARTED',`采集当前站点 ${url.hostname}`);
  if(url.hostname==='qn.taobao.com'&&url.pathname.endsWith('/coupon')){
    try{return await captureCoupons(tab.id,job,s.token,s.installationId);}
    catch(error){await reportEvent(job,s.token,'PAGE_CAPTURE_FAILED',String(error));throw error;}
  }
  const snapshot=(await chrome.scripting.executeScript({target:{tabId:tab.id},world:'MAIN',func:pageRead}))[0]?.result;if(!snapshot)throw Error('当前页内容读取失败');
  const item=url.searchParams.get('id')||url.searchParams.get('itemId');const sku=url.searchParams.get('skuId')||url.searchParams.get('sku_id');
  if(url.hostname!=='detail.tmall.com')throw Error('当前扩展仅对指定 SKU 页面提供结构化价格采集；券后台缺完整分页和字段证明，暂不提交通过证据。赠品请用官方导出。');
  const entry=job.plan.entries.find((x:any)=>x.item_id===item&&x.sku_id===sku);
  if(!entry)throw Error('当前商品/SKU 不在冻结清单中，或页面链接未提供完整 SKU ID');
  if(!job.plan.modules.includes('price'))throw Error('本次计划未选择页面价检查');
  if(job.plan.price_source==='seller_common')throw Error('本计划读取卖家后台普惠券后价，请使用自动核查；不采集前台个人场景价');
  if(job.run.observations.some((o:any)=>o.entry_id===entry.id&&o.module==='price'))throw Error('当前运行已有该 SKU 的观测；复查请新建运行');
  // A merchant pairing token does not prove that the browser still has a seller login.
  // Check permission in this very Chrome profile, including price-only plans.
  let sellerTab=(await chrome.tabs.query({url:'https://qn.taobao.com/home.htm/coupon*'}))[0];
  if(!sellerTab?.id)sellerTab=await chrome.tabs.create({url:'https://qn.taobao.com/home.htm/coupon?defaultTab=itemCouponList',active:false});
  if(!sellerTab?.id)throw Error('无法确认当前卖家会话');
  await waitReady(sellerTab.id,'coupon');
  const sellerQuery=(await chrome.scripting.executeScript({target:{tabId:sellerTab.id},world:'MAIN',func:sellerAccessCheck,args:[entry.item_id,true]}))[0]?.result;
  if(sellerQuery?.collector_error)throw Error(sellerQuery.collector_error);
  if(!sellerQuery)throw Error('未取得当前卖家只读权限证明；不切换买家账号');
  const parsed=readPrice(snapshot,entry,job.plan,sceneConfirmed);
  (parsed.data as any).seller_session={success:true,query:sellerQuery.query,received_at:sellerQuery.received_at};
  const heartbeat=await request(`/collector/${job.run.id}/heartbeat`,s.token,'POST',{version:VERSION,installation_id:s.installationId});
  const observation={event_id:crypto.randomUUID(),sequence:heartbeat.sequence+1,entry_id:entry.id,module:'price',captured_at:new Date().toISOString(),source_url:snapshot.url,shop_name:parsed.data.context.shop_visible?job.plan.shop_name:'页面店铺未独立确认',complete:parsed.complete,provenance:'browser',data:parsed.data,error:parsed.error};
  await request(`/collector/${job.run.id}/observations`,s.token,'POST',observation);
  if(!parsed.complete)await reportEvent(job,s.token,'PAGE_CAPTURE_FAILED',parsed.error||'页面信息不完整');
  return {run_id:job.run.id,item_id:entry.item_id,sku_id:entry.sku_id,accepted:true,complete:parsed.complete,reason:parsed.error||'价格证据已接收，最终结论请以本地报告为准'};
}
export async function captureCoupons(tabId:number,job:Job,token:string,installationId:string,plannedItemId?:string){
  const read=async()=>(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:couponPageRead}))[0]?.result as any;
  let page=await read();if(page?.error)throw Error(page.error);
  const itemId=plannedItemId??page.itemId;
  if(!/^\d{5,30}$/.test(itemId))throw Error('请先在优惠券管理页输入本期商品ID并点击搜索');
  const matched=job.plan.entries.filter(e=>e.item_id===itemId);
  if(!matched.length)throw Error('筛选商品ID不在冻结清单中');
  if(!page.shopVisible||job.plan.shop_name!=='碧柔官方旗舰店')throw Error('页面无法确认目标店铺');
  if(!job.plan.modules.includes('coupon')&&!job.plan.modules.includes('stock'))throw Error('本次计划未选券或券量核验');
  if(!plannedItemId)await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:couponSearch});
  const collected=await enumerateCouponQueries(itemId,async currentPage=>{
    const value=(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:couponAccessCheck,args:[itemId,currentPage,true]}))[0]?.result;
    if(!value)throw Error('未取得当前页的只读查询响应');
    if('collector_error' in value)throw Error(value.collector_error);
    return value;
  });
  page=await read();
  if(page?.error||!page.shopVisible||(!plannedItemId&&page.itemId!==itemId))throw Error('采集期间店铺或商品筛选发生变化，当前查询不能提交');
  await resumeLogin(job,token);
  const {coupons,total:expectedTotal,pages,query_receipts,captured_at}=collected;
  let accepted=0;
  for(const entry of matched){for(const module of ['coupon','stock']){
    if(!job.plan.modules.includes(module))continue;
    if(job.run.observations.some((o:any)=>o.entry_id===entry.id&&o.module===module))continue;
    const heartbeat=await request(`/collector/${job.run.id}/heartbeat`,token,'POST',{version:VERSION,installation_id:installationId});
    await request(`/collector/${job.run.id}/observations`,token,'POST',{event_id:crypto.randomUUID(),sequence:heartbeat.sequence+1,
      entry_id:entry.id,module,captured_at,source_url:'https://shell.mkt.taobao.com/coupon/getActivities',shop_name:job.plan.shop_name,
      complete:true,provenance:'browser',data:{item_id:entry.item_id,coupons,total:expectedTotal,enumeration_complete:true,
        pages,filtered_item_id:itemId,query_receipts,scope_basis:'merchant_read_query_itemIds',page_context:{url:page.url,shop_visible:page.shopVisible,filtered_item_id:page.itemId,query_item_id:itemId,selection_basis:plannedItemId?'frozen_plan':'visible_filter'}}});
    accepted++;
  }}
  return {run_id:job.run.id,item_id:itemId,pages:pages.length,coupons:coupons.length,observations:accepted,
    message:'完整分页证据已接收；本期阶段、券匹配与券量结论请以本地报告为准'};
}
function setCouponFilter(itemId:string){
  const pane=[...document.querySelectorAll('[role="tabpanel"]')].find(e=>!!e.querySelector('input[placeholder="商品ID"]')&&!!e.getClientRects().length);
  const input=pane?.querySelector('input[placeholder="商品ID"]') as HTMLInputElement|null;
  if(!input)throw Error('未找到商品ID查询框');
  const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')?.set;
  if(!setter)throw Error('无法设置查询条件');
  setter.call(input,itemId);input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));
  return input.value;
}
function clearCouponFilters(){
  const pane=[...document.querySelectorAll('[role="tabpanel"]')].find(e=>!!e.querySelector('input[placeholder="商品ID"]')&&!!e.getClientRects().length);
  const clear=[...(pane?.querySelectorAll('button')||[])].find(e=>e.textContent?.includes('清空条件')) as HTMLButtonElement|undefined;
  if(!clear)throw Error('未找到清空查询条件按钮，不能排除旧筛选影响');
  clear.click();
}
let automaticBusy=false;
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
export function loginRequired(error:unknown){return /LOGIN_REQUIRED|SESSION_EXPIRED|SESSION_TIMEOUT|NOT_LOGIN|NEED_LOGIN|未登录|请先登录|登录失效|登录已过期/i.test(String(error));}
export function loginUrl(url=''){try{const u=new URL(url);return ['login.taobao.com','login.tmall.com','passport.taobao.com','loginmyseller.taobao.com','havanalogin.taobao.com'].includes(u.hostname)||/\/(?:login|member\/login)(?:[./?]|$)/i.test(u.pathname);}catch{return false;}}
async function loginBlocked(tabId?:number){
  if(tabId===undefined)return false;
  let tab:chrome.tabs.Tab;try{tab=await chrome.tabs.get(tabId);}catch{return false;}
  if(loginUrl(tab.url))return true;
  try{return (await chrome.scripting.executeScript({target:{tabId},func:()=>[...document.querySelectorAll('iframe[src*="login.taobao.com"],iframe[src*="login.tmall.com"],iframe[src*="loginmyseller.taobao.com"],iframe[src*="havanalogin.taobao.com"],#login-form,#loginForm,input[type="password"]')].some(e=>!!e.getClientRects().length)?'LOGIN_REQUIRED':null}))[0]?.result==='LOGIN_REQUIRED';}catch{return false;}
}
async function merchantTab(job:Job):Promise<chrome.tabs.Tab>{
  const waiting=(job.run as any).login_wait?.source==='oms'?undefined:(job.run as any).login_wait?.tab_id;
  if(typeof waiting==='number'){
    try{const tab=await chrome.tabs.get(waiting);if(loginUrl(tab.url))throw Error('LOGIN_REQUIRED:'+waiting);
      if(tab.url?.startsWith('https://qn.taobao.com/home.htm/coupon'))return tab;
      const updated=await chrome.tabs.update(waiting,{url:'https://qn.taobao.com/home.htm/coupon?defaultTab=itemCouponList',active:false});
      if(updated)return updated;
    }catch(error){if(loginRequired(error))throw error;}
  }
  const tab=(await chrome.tabs.query({url:'https://qn.taobao.com/home.htm/coupon*'}))[0]||await chrome.tabs.create({url:'https://qn.taobao.com/home.htm/coupon?defaultTab=itemCouponList',active:false});
  if(!tab)throw Error('未能打开卖家查询标签');return tab;
}
async function deferLogin(job:Job,token:string,error:unknown,tabId?:number){
  if(!loginRequired(error)&&!await loginBlocked(tabId))return false;
  const id=tabId??(job.run as any).login_wait?.tab_id??Number(String(error).match(/LOGIN_REQUIRED:(\d+)/)?.[1]);
  if(!Number.isSafeInteger(id))return false;
  await request(`/collector/${job.run.id}/auto-state`,token,'POST',{state:'WAITING_LOGIN',login_tab_id:id,login_source:/OMS_LOGIN_REQUIRED/.test(String(error))?'oms':'merchant'});
  if(job.run.auto_collection!=='WAITING_LOGIN'||(job.run as any).login_wait?.tab_id!==id){
    await chrome.tabs.update(id,{active:true}).catch(()=>{});
    // The local program shows a persistent notice; this badge also survives popup closure.
    await chrome.action?.setBadgeText({text:'登录'}).catch(()=>{});
  }
  return true;
}
async function resumeLogin(job:Job,token:string){
  if(job.run.auto_collection!=='WAITING_LOGIN')return;
  await request(`/collector/${job.run.id}/auto-state`,token,'POST',{state:'RUNNING'});
  job.run.auto_collection='RUNNING';
  await chrome.action?.setBadgeText({text:''}).catch(()=>{});
}
export async function openPriceTab(url:string){
  const saved=await chrome.storage.local.get('autoPriceTab');
  let tab:chrome.tabs.Tab|undefined;
  if(typeof saved.autoPriceTab==='number'){try{tab=await chrome.tabs.get(saved.autoPriceTab);}catch{}}
  if(tab?.id&&tab.url?.startsWith('https://detail.tmall.com/item.htm?')){
    try{tab=await chrome.tabs.update(tab.id,{url,active:false});}
    catch{tab=await chrome.tabs.create({url,active:false});}
  }else tab=await chrome.tabs.create({url,active:false});
  if(!tab?.id)throw Error('未能打开指定SKU页');
  await chrome.storage.local.set({autoPriceTab:tab.id});
  return tab.id;
}
export async function waitReady(tabId:number,kind:'coupon'|'price'){
  for(let attempt=0;attempt<120;attempt++){
    const tab=await chrome.tabs.get(tabId); // A closed tab fails immediately; navigation races may retry below.
    if(loginUrl(tab.url))throw Error('LOGIN_REQUIRED:'+tabId);
    try{
      // Ad/analytics resources can keep tabs.status=loading after the actual form is usable.
      // Wait on the required data/visible controls, with a bounded cold-profile allowance.
    const ready=(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:(kind:string)=>{
      if([...document.querySelectorAll('iframe[src*="login.taobao.com"],iframe[src*="login.tmall.com"],iframe[src*="loginmyseller.taobao.com"],iframe[src*="havanalogin.taobao.com"],#login-form,#loginForm,input[type="password"]')].some(e=>!!e.getClientRects().length))return 'LOGIN_REQUIRED';
      return kind==='coupon'?[...document.querySelectorAll('input[placeholder="商品ID"]')].some(e=>!!e.getClientRects().length):!!(window as any).__ICE_APP_CONTEXT__?.loaderData?.home?.data?.res?.skuBase;
    },args:[kind]}))[0]?.result;
      if(ready==='LOGIN_REQUIRED')throw Error('LOGIN_REQUIRED:'+tabId);
      if(ready)return;
    }catch(error){if(loginRequired(error))throw error;/* A new document may replace the frame while Chrome grants the script context. */}
    await pause(500);
  }
  if(await loginBlocked(tabId))throw Error('LOGIN_REQUIRED:'+tabId);
  throw Error('页面未在限定时间内就绪，无法确认查询控件；请检查页面结构或网络');
}
export async function runAutomatic(token:string,installationId:string){
  if(automaticBusy)return;automaticBusy=true;
  let job:Job|undefined,activeTabId:number|undefined;
  try{
    const deadline=Date.now()+20000;
    do {
    activeTabId=undefined;
    const jobs:Job[]=await request('/collector/jobs',token);
    job=jobs.find(j=>['QUEUED','RUNNING','WAITING_LOGIN'].includes(j.run.auto_collection||''));
    if(!job)return;
    await request(`/collector/${job.run.id}/heartbeat`,token,'POST',{version:VERSION,installation_id:installationId});
    if(job.run.auto_collection==='QUEUED')await request(`/collector/${job.run.id}/auto-state`,token,'POST',{state:'RUNNING'});
    const has=(entry:any,module:string)=>job!.run.observations.some(o=>o.entry_id===entry.id&&o.module===module);
    const couponEntry=job.plan.entries.find(e=>['coupon','stock'].some(m=>job!.plan.modules.includes(m)&&!has(e,m)));
    if(couponEntry){
      await request('/collector/'+job.run.id+'/progress',token,'POST',{stage:'coupon',item_id:couponEntry.item_id});
      try{
      let tab=await merchantTab(job);activeTabId=tab.id;
      if(!tab.id)throw Error('未能打开优惠券查询页');
      await waitReady(tab.id,'coupon');
      await captureCoupons(tab.id,job,token,installationId,couponEntry.item_id);
      }catch(error){
        if(await deferLogin(job,token,error,activeTabId))return;
        const latest:Job[]=await request('/collector/jobs',token);
        const observations=latest.find(j=>j.run.id===job!.run.id)?.run.observations||[];
        for(const entry of job.plan.entries.filter(e=>e.item_id===couponEntry.item_id))for(const module of ['coupon','stock']){
          if(!job.plan.modules.includes(module)||observations.some(o=>o.entry_id===entry.id&&o.module===module))continue;
          const heartbeat=await request(`/collector/${job.run.id}/heartbeat`,token,'POST',{version:VERSION,installation_id:installationId});
          await request(`/collector/${job.run.id}/observations`,token,'POST',{event_id:crypto.randomUUID(),sequence:heartbeat.sequence+1,entry_id:entry.id,module,captured_at:new Date().toISOString(),source_url:'https://shell.mkt.taobao.com/coupon/getActivities',shop_name:job.plan.shop_name,complete:false,provenance:'browser',data:{item_id:entry.item_id},error:'当前商品券采集失败，其他商品继续：'+String(error)});
        }
      }
      continue; // Durable observations determine the next item after a worker restart.
    }
    const priceEntry=job.plan.entries.find(e=>job!.plan.modules.includes('price')&&!has(e,'price'));
    if(priceEntry){
      await request(`/collector/${job.run.id}/progress`,token,'POST',{stage:'price',item_id:priceEntry.item_id});
      if(job.plan.price_source==='seller_common'){
        await captureSellerPrices(job,priceEntry.item_id,token,installationId);
        continue;
      }
      if(!priceEntry.sku_id){
        const heartbeat=await request(`/collector/${job.run.id}/heartbeat`,token,'POST',{version:VERSION,installation_id:installationId});
        await request(`/collector/${job.run.id}/observations`,token,'POST',{event_id:crypto.randomUUID(),sequence:heartbeat.sequence+1,entry_id:priceEntry.id,module:'price',captured_at:new Date().toISOString(),source_url:'https://detail.tmall.com/item.htm?id='+priceEntry.item_id,shop_name:job.plan.shop_name,complete:false,provenance:'browser',data:{item_id:priceEntry.item_id,account_mode:'seller'},error:'缺少SKU ID，不能确认页面价格；其他完整对象继续采集'});
        continue;
      }
      const url=`https://detail.tmall.com/item.htm?id=${priceEntry.item_id}&skuId=${priceEntry.sku_id}`;
      // Dedicated tab: ordinary user tabs are never reused or silently navigated.
      try{
        const tabId=await openPriceTab(url);activeTabId=tabId;
        await waitReady(tabId,'price');await pause(1500);
        await capture(job.plan.buyer_scene_confirmed===true,tabId);
      }catch(error){
        if(await deferLogin(job,token,error,activeTabId))return;
        const latest:Job[]=await request('/collector/jobs',token);
        if(!latest.find(j=>j.run.id===job!.run.id)?.run.observations.some(o=>o.entry_id===priceEntry.id&&o.module==='price')){
          const heartbeat=await request(`/collector/${job.run.id}/heartbeat`,token,'POST',{version:VERSION,installation_id:installationId});
          await request(`/collector/${job.run.id}/observations`,token,'POST',{event_id:crypto.randomUUID(),sequence:heartbeat.sequence+1,entry_id:priceEntry.id,module:'price',captured_at:new Date().toISOString(),source_url:url,shop_name:job.plan.shop_name,complete:false,provenance:'browser',data:{item_id:priceEntry.item_id,sku_id:priceEntry.sku_id,account_mode:'seller'},error:'卖家配置中页面采集失败：'+String(error)});
        }
      }
      continue;
    }
    if(job.plan.modules.includes('gift')&&job.plan.entries.some(e=>!has(e,'gift'))){
      await request(`/collector/${job.run.id}/progress`,token,'POST',{stage:'gift'});
      try{
        let oms:any;
        if(['dual_separate','rules_separate_v2'].includes(job.plan.gift_channel_mode||'')){
          const saved=(job.run as any).login_wait;
          let omsTab:chrome.tabs.Tab|undefined;
          if(saved?.source==='oms')try{omsTab=await chrome.tabs.get(saved.tab_id);}catch{}
          omsTab=omsTab||(await chrome.tabs.query({url:'https://oms4.baozun.com/*'}))[0]||await chrome.tabs.create({url:'https://oms4.baozun.com/promotion/promotion-gift-list?target=tail',active:false});
          if(!omsTab?.id)throw Error('未能打开OMS赠品查询页');activeTabId=omsTab.id;
          if(!(omsTab.url||omsTab.pendingUrl)?.startsWith('https://oms4.baozun.com/promotion/promotion-gift-list')){
            if(saved?.source==='oms'&&!omsTab.url?.startsWith('https://oms4.baozun.com/'))throw Error('OMS_LOGIN_REQUIRED');
            await chrome.tabs.update(omsTab.id,{url:'https://oms4.baozun.com/promotion/promotion-gift-list?target=tail',active:false});await pause(2000);
          }
          const tabId=omsTab.id;
          const query=async(action:string,value:any)=>{
            await request(`/collector/${job!.run.id}/heartbeat`,token,'POST',{version:VERSION,installation_id:installationId});
            const tab=await chrome.tabs.get(tabId);
            if(tab.status==='loading')return {collector_error:'OMS页面正在加载'};
            if(!tab.url?.startsWith('https://oms4.baozun.com/'))throw Error('OMS_LOGIN_REQUIRED');
            return (await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:omsRead,args:[action,value]}))[0]?.result;
          };
          await prepareOms(query,pause);
          if(!job.plan.phase_start||!job.plan.phase_end)throw Error('OMS活动阶段缺失');
          oms=await collectOms(query,job.plan.phase_start,job.plan.phase_end,async(done,total)=>request(`/collector/${job!.run.id}/progress`,token,'POST',{stage:'gift',gift_progress:{phase:'oms',done,total}}));
          if(job.plan.gift_channel_mode==='rules_separate_v2')await request(`/collector/${job.run.id}/oms-gifts`,token,'POST',oms);
          await resumeLogin(job,token);
        }
        let tab=await merchantTab(job);activeTabId=tab.id;
        if(!tab.id)throw Error('未取得卖家赠品查询页面');
        await waitReady(tab.id,'coupon');
        const seller=(await chrome.scripting.executeScript({target:{tabId:tab.id},world:'MAIN',func:sellerAccessCheck,args:[job.plan.entries[0].item_id,true]}))[0]?.result;
        if(seller?.collector_error)throw Error(seller.collector_error);
        if(!seller?.success)throw Error('未证明当前卖家查询权限');
        const shopVisible=(await chrome.scripting.executeScript({target:{tabId:tab.id},func:(shop:string)=>document.body.innerText.includes(shop),args:[job.plan.shop_name]}))[0]?.result;
        if(!shopVisible)throw Error('卖家页面店铺名称不一致');
        const query=async(action:string,value:number|string)=>{
          await request(`/collector/${job!.run.id}/heartbeat`,token,'POST',{version:VERSION,installation_id:installationId});
          return (await chrome.scripting.executeScript({target:{tabId:tab.id!},world:'MAIN',func:giftRead,args:[action,value]}))[0]?.result;
        };
        if(!job.plan.phase_start||!job.plan.phase_end)throw Error('赠品阶段缺失');
        const progress=async(gift_progress:any)=>{await request(`/collector/${job!.run.id}/progress`,token,'POST',{stage:'gift',gift_progress});};
        const batch=await collectGiftExports(query,job.plan.phase_start,job.plan.phase_end,pause,progress);
        await resumeLogin(job,token);
        await progress({phase:'matching',done:0,total:job.plan.entries.length});
        await request(`/collector/${job.run.id}/gift-exports`,token,'POST',{...batch,...(oms?{oms}:{}),shop_name:job.plan.shop_name,seller_session:seller,captured_at:new Date().toISOString()});
      }catch(error){
        if(await deferLogin(job,token,error,activeTabId))return;
        const current:Job[]=await request('/collector/jobs',token);
        const observations=current.find(j=>j.run.id===job!.run.id)?.run.observations||[];
        for(const entry of job.plan.entries.filter(e=>!observations.some(o=>o.entry_id===e.id&&o.module==='gift'))){
          const heartbeat=await request(`/collector/${job.run.id}/heartbeat`,token,'POST',{version:VERSION,installation_id:installationId});
          await request(`/collector/${job.run.id}/observations`,token,'POST',{event_id:crypto.randomUUID(),sequence:heartbeat.sequence+1,entry_id:entry.id,module:'gift',captured_at:new Date().toISOString(),source_url:'https://shell.mkt.taobao.com/unified/itemFreeGift/getActivities',shop_name:job.plan.shop_name,complete:false,provenance:'browser',data:{item_id:entry.item_id,sku_id:entry.sku_id},error:'赠品渠道读取未完成，保留待确认：'+String(error)});
        }
      }
      continue;
    }
    await request(`/collector/${job.run.id}/progress`,token,'POST',{stage:'report'});
    await request(`/collector/${job.run.id}/auto-state`,token,'POST',{state:'COMPLETED'});
    return;
    } while(Date.now()<deadline);
  }catch(error){
    if(job&&await deferLogin(job,token,error,activeTabId))return;
    if(job)await request(`/collector/${job.run.id}/auto-state`,token,'POST',{state:'FAILED',error:String(error)}).catch(()=>{});
  }finally{automaticBusy=false;}
}
export async function captureSellerPrices(job:Job,itemId:string,token:string,installationId:string){
  let receipt:any,seller:any,error:string|undefined,tabId:number|undefined;
  try{
    let tab=await merchantTab(job);tabId=tab.id;
    if(!tab.id)throw Error('未能打开当前卖家查询页');
    await waitReady(tab.id,'coupon');
    const visible=(await chrome.scripting.executeScript({target:{tabId:tab.id},func:(shop:string)=>document.body.innerText.includes(shop),args:[job.plan.shop_name]}))[0]?.result;
    if(!visible)throw Error('当前卖家店铺与冻结计划不一致');
    seller=(await chrome.scripting.executeScript({target:{tabId:tab.id},world:'MAIN',func:sellerAccessCheck,args:[itemId,true]}))[0]?.result;
    if(seller?.collector_error)throw Error(seller.collector_error);
    if(!seller?.success)throw Error('当前卖家价格查询缺少有效权限证明');
    const sellerTab=tab.id;
    receipt=await collectSellerPrice(async()=>(await chrome.scripting.executeScript({target:{tabId:sellerTab},world:'MAIN',func:sellerPriceRead,args:[itemId]}))[0]?.result,pause);
    if(!receipt||receipt.collector_error)throw Error(receipt?.collector_error||'后台普惠价格查询未返回');
    await resumeLogin(job,token);
  }catch(e){if(loginRequired(e)||await loginBlocked(tabId))throw Error('LOGIN_REQUIRED:'+(tabId??(job.run as any).login_wait?.tab_id));error='同卖家后台普惠价格采集失败：'+String(e);}
  // Durable observations allocate the next item. No individual buyer page or login.
  const current:Job[]=await request('/collector/jobs',token);
  const saved=current.find(j=>j.run.id===job.run.id);
  if(!saved)return;
  for(const entry of job.plan.entries.filter(e=>e.item_id===itemId)){
    if(saved.run.observations.some(o=>o.entry_id===entry.id&&o.module==='price'))continue;
    const heartbeat=await request(`/collector/${job.run.id}/heartbeat`,token,'POST',{version:VERSION,installation_id:installationId});
    const incomplete=error||(!entry.sku_id?'缺少指定SKU ID':entry.quantity!==1?'后台普惠口径仅验证一件该SKU，多件/凑单未适配':!receipt?.payload?.skus?.some((s:any)=>s.sku_id===entry.sku_id)?'后台响应未找到指定SKU':undefined);
    await request(`/collector/${job.run.id}/observations`,token,'POST',{event_id:crypto.randomUUID(),sequence:heartbeat.sequence+1,entry_id:entry.id,module:'price',captured_at:new Date().toISOString(),source_url:'https://shell.mkt.taobao.com/oneclick/getSkuList',shop_name:job.plan.shop_name,complete:!incomplete,provenance:'browser',error:incomplete||null,
      data:{item_id:itemId,sku_id:entry.sku_id,price_source:'seller_common',account_mode:'seller',label:'当前普惠券后价',...(receipt&&!error?{price_receipt:receipt,seller_session:seller}:{})}});
  }
}
export async function handle(message:any){const s=await state();if(message.kind==='status'){
    if(!s.token)return {paired:false,installationId:s.installationId,scope:s.scope};
    try{const verified=await request('/collector/status?version='+VERSION,s.token);return {paired:true,installationId:s.installationId,scope:verified.scope,version:VERSION,serverVersion:verified.version};}
    catch(error){if((error as any).status===401){await chrome.storage.local.remove(['token','scope']);await chrome.alarms.clear('heartbeat');return {paired:false,installationId:s.installationId,message:'原配对已失效，请使用本地程序的新配对码连接。'};}return {paired:false,storedPair:true,installationId:s.installationId,message:'本地程序暂时不可达，已有配对尚未通过验证。请检查程序是否启动。'};}
  }if(message.kind==='pair'){const code=String(message.code||'').trim().toUpperCase();if(!/^[A-F0-9]{8}$/.test(code))throw Error('配对码应为 8 位字符');const r=await fetch(BASE+'/pair/redeem',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code,installation_id:s.installationId})});const out=await r.json();if(!r.ok)throw Error(out.detail||'配对失败');await chrome.storage.local.set({token:out.token,scope:out.scope});await chrome.alarms.create('heartbeat',{periodInMinutes:0.5});return {paired:true};}
  if(message.kind==='disconnect'){if(s.token){try{await request('/collector/disconnect',s.token,'POST',{});}catch(error){if((error as any).status!==401)throw error;}}await chrome.storage.local.remove(['token','scope']);await chrome.alarms.clear('heartbeat');return {paired:false};}
  if(!s.token)throw Error('请先连接本地程序');throw Error('请回到本地程序一键开始核验，助手会自动采集。');}
chrome.runtime.onMessage.addListener((message,_sender,reply)=>{handle(message).then(value=>reply({ok:true,value})).catch(error=>reply({ok:false,error:String(error)}));return true;});
chrome.alarms.onAlarm.addListener(async alarm=>{if(alarm.name!=='heartbeat')return;try{const s=await state();if(!s.token)return;const jobs:Job[]=await request('/collector/jobs',s.token);for(const job of jobs)await request(`/collector/${job.run.id}/heartbeat`,s.token,'POST',{version:VERSION,installation_id:s.installationId});await runAutomatic(s.token,s.installationId);}catch{/* Service records the missing heartbeat and raises a gap; do not invent a successful collection. */}});
async function restoreAlarm(){const s=await state();if(s.token)await chrome.alarms.create('heartbeat',{periodInMinutes:0.5});}
chrome.runtime.onInstalled.addListener(()=>{void restoreAlarm();});
chrome.runtime.onStartup.addListener(()=>{void restoreAlarm();});

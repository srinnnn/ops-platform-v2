// Runs in the OMS page. Credentials remain in this document's closure and never
// appear in receipts. Only the two observed read endpoints can be called.
export async function omsRead(action:string,value:any=0):Promise<any>{
 try{
  if(location.origin!=='https://oms4.baozun.com')throw Error('OMS_LOGIN_REQUIRED');
  const shop='碧柔天猫官方旗舰店（新）',code='BIORE0S04';
  if(!document.querySelector('header')?.innerText.includes(shop)&&!document.querySelector('[role="banner"]')?.textContent?.includes(shop)&&!document.body.innerText.includes(shop))throw Error(/登录|login/i.test(document.body.innerText)?'OMS_LOGIN_REQUIRED':'OMS店铺无法确认');
  const w=window as any;
  if(action==='bootstrap'){
   if(!w.__bioreOmsReadonly){
    const search=[...document.querySelectorAll('main button')].find(e=>e.textContent?.trim()==='搜索') as HTMLButtonElement|undefined;
    if(!search)throw Error('OMS列表查询按钮缺失');
    const headers:Record<string,string>={};
    const open=XMLHttpRequest.prototype.open,set=XMLHttpRequest.prototype.setRequestHeader;
    const tracked=new WeakSet<XMLHttpRequest>();
    XMLHttpRequest.prototype.open=function(...args:any[]){if(args[0]==='POST'&&args[1]==='https://api-oms4.baozun.com/oms4/sp/searchSpInfoList')tracked.add(this);return (open as any).apply(this,args);};
    XMLHttpRequest.prototype.setRequestHeader=function(k:string,v:string){if(tracked.has(this)&&['currentorgid','saastenantcode','saastenanttoken','token','loginname','lang','timezone','requestorigin','content-type'].includes(k.toLowerCase()))headers[k]=v;return set.call(this,k,v);};
    w.__bioreOmsReadonly={ready:()=>Object.keys(headers).some(k=>k.toLowerCase()==='token'),read:async(path:string,body:any)=>{
     if(!['searchSpInfoList','searchSingleSpInfo'].includes(path))throw Error('OMS操作不在只读白名单');
     if(!Object.keys(headers).some(k=>k.toLowerCase()==='token'))throw Error('OMS查询上下文尚未就绪');
     const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);
     try{const response=await fetch('https://api-oms4.baozun.com/oms4/sp/'+path,{method:'POST',credentials:'include',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body),signal:controller.signal});
      if(response.status===401||/login|sso/i.test(response.url))throw Error('OMS_LOGIN_REQUIRED');
      if(!response.ok)throw Error('OMS查询失败 HTTP '+response.status);
      const r=await response.json();if(r.isSuccess!==true)throw Error(/login|登录|token|session/i.test(String(r.code)+' '+String(r.msg))?'OMS_LOGIN_REQUIRED':'OMS只读查询未成功');return r.data;
     }finally{clearTimeout(timer);}
    }};
    search.click();
   }
   return {shop_name:shop,shop_code:code,ready:w.__bioreOmsReadonly.ready()};
  }
  if(!w.__bioreOmsReadonly)throw Error('OMS只读查询尚未初始化');
  const pick=(x:any,keys:string[])=>Object.fromEntries(keys.map(k=>[k,x[k]??null]));
  const activity=(a:any)=>({...pick(a,['id','spDocNo','shopCode','shopName','spName','status','lastModifyTime','ruleType','orderType','spApply','buyerMemo','sellerMemo','designationGuidesType','shoppingGuides','attendPromotionMemberSwitch','attendPromotionMember','repeatAttendCheck','maxApplyNum','firstOrderNotAttend','rdOrderLabels','groupNo','groupName','spOrderSourceTypes']),
   spInfoTimeSlotList:(a.spInfoTimeSlotList||[]).map((t:any)=>pick(t,['paymentStatus','tsStartTime','tsEndTime','isPresell','timeType']))});
  let data:any,query:any;
  if(action==='list'){
   if(!Number.isSafeInteger(value)||value<0||value>99)throw Error('OMS页码无效');
   const body={params:{spInfoOrderExtList:[{specialType:null}],_submitted:true,_submitting:false},page:{size:20,start:value*20,skip:value*20},httpOptions:{responseType:'json'},_cache:false,_loading:false,_noEmitOnError:false,sorts:[{field:'createTime',type:'desc'}]};
   data=await w.__bioreOmsReadonly.read('searchSpInfoList',body);query={endpoint:'searchSpInfoList',body};
   if(!Number.isSafeInteger(data.count)||data.count<0||data.count>2000||data.size!==20||data.start!==value*20||!Array.isArray(data.items)||data.items.length!==Math.max(0,Math.min(20,data.count-value*20)))throw Error('OMS分页元数据不一致');
   data={total:data.count,page:value,activities:data.items.map(activity)};
  }else if(action==='detail'){
   if(!value||!/^PM\d{8,30}$/.test(value.spDocNo)||!/^[a-f0-9]{24}$/.test(value.id)||value.shopCode!==code)throw Error('OMS活动范围无效');
   const body={spDocNo:value.spDocNo,shopCode:code,id:value.id};
   const a=await w.__bioreOmsReadonly.read('searchSingleSpInfo',body);query={endpoint:'searchSingleSpInfo',body};
   if(a.id!==value.id||a.spDocNo!==value.spDocNo||a.shopCode!==code||!Array.isArray(a.spRuleList))throw Error('OMS活动详情范围不一致');
   data={...activity(a),spRuleList:a.spRuleList.map((r:any)=>({...pick(r,['id','rulePriority','ruleDescription','rulePrice','ruleItemRows','ruleTotalItemQty','priceDoubled','totalQtyDoubled','skuQtyDoubled','maxExecuteTimes']),
    spRuleDetailList:(r.spRuleDetailList||[]).map((d:any)=>({...pick(d,['rdSkuType','rdSkuContent','productTagCode','productTagName','comboApplyMode','excludeComboTypeFlag','excludeComboType','rdTotalItemQty','rdSkuRows']),skuList:(d.skuList||[]).map((s:any)=>pick(s,['pfSkuId','extCode','extName','extSkuType'])),has_exclusions:!!d.excludeComboList?.length,has_assembled:!!d.assembleSku?.length})),
    spGiftList:(r.spGiftList||[]).map((g:any)=>({...pick(g,['id','once','giftApply']),spGiftSkuList:(g.spGiftSkuList||[]).map((s:any)=>pick(s,['skuCode','skuName','barCode','qty','gsPriority','gsTotalCount','invStatus']))}))}))};
  }else throw Error('OMS操作不在只读白名单');
  const stable=(v:any):string=>Array.isArray(v)?'['+v.map(stable).join(',')+']':v!==null&&typeof v==='object'?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')+'}':JSON.stringify(v);
  const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(stable(data))))].map(x=>x.toString(16).padStart(2,'0')).join('');
  return {query,data,received_at:new Date().toISOString(),fields_sha256:hash,shop_code:code,shop_name:shop};
 }catch(error){return {collector_error:String(error).slice(0,500)};}
}

export async function prepareOms(query:(action:string,value:any)=>Promise<any>,pause:(ms:number)=>Promise<unknown>){
 for(let attempt=0;attempt<60;attempt++){
  const r=await query('bootstrap',0);
  if(r?.collector_error){
   if(!/OMS店铺无法确认|OMS列表查询按钮缺失|OMS页面正在加载/.test(r.collector_error))throw Error(r.collector_error);
  }else if(r?.ready===true)return;
  await pause(500);
 }
 throw Error('OMS页面或查询登录状态未就绪，请确认后台页面已加载后重试');
}

export async function collectOms(query:(action:string,value:any)=>Promise<any>,start:string,end:string,progress:(done:number,total:number)=>Promise<unknown>){
 const read=async(a:string,v:any)=>{const r=await query(a,v);if(!r||r.collector_error)throw Error(r?.collector_error||'OMS查询无响应');return r;};
 const pages:any[]=[],all:any[]=[];let total:number|undefined;
 for(let p=0;p<100;p++){const r=await read('list',p);if(r.data.page!==p||total!==undefined&&r.data.total!==total)throw Error('OMS分页期间数量变化');total=r.data.total;pages.push(r);all.push(...r.data.activities);if(all.length===total)break;}
 if(all.length!==total||new Set(all.map(a=>a.id)).size!==total)throw Error('OMS分页缺失或活动重复');
 const iso=(t:string)=>Date.parse(t.replace(' ','T')+'+08:00');
 const selected=all.filter(a=>a.spInfoTimeSlotList.some((t:any)=>iso(t.tsStartTime)<=Date.parse(end)&&iso(t.tsEndTime)>=Date.parse(start)));
 if(selected.length>100)throw Error('本期OMS活动超过100个，保留缺口');
 const details:any[]=[];await progress(0,selected.length);
 for(const a of selected){details.push(await read('detail',a));await progress(details.length,selected.length);}
 const after_pages=[];for(let p=0;p<pages.length;p++)after_pages.push(await read('list',p));
 if(after_pages.some((r,i)=>r.fields_sha256!==pages[i].fields_sha256))throw Error('OMS活动在读取期间变化，请重新核查');
 // Re-read details too: child rule edits need not change the list's row count.
 const after_details=[];
 for(let i=0;i<details.length;i++){const r=await read('detail',selected[i]);if(r.fields_sha256!==details[i].fields_sha256)throw Error('OMS赠品规则在读取期间变化');after_details.push(r);}
 return {pages,after_pages,details,after_details,scope:'oms_tail_readonly_v1'};
}

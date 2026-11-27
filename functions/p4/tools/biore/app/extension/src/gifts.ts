// Injected into the existing seller page. Only the four observed read/export
// endpoints are reachable; raw DTOs, account identifiers and cookies stay there.
export async function giftRead(action:string, value:number|string=1):Promise<any>{
  try{
    const base='https://shell.mkt.taobao.com/unified/itemFreeGift/';
    const page=action==='list'?Number(value):0;
    if(action==='list'&&(!Number.isSafeInteger(page)||page<1||page>100))throw Error('赠品页码无效');
    if(action!=='list'&&(!['submit','poll','download'].includes(action)||!/^\d{6,30}$/.test(String(value))))throw Error('赠品只读操作或活动ID无效');
    const body={pageSize:10,itemIdOrName:'',curPage:page,queryPageValid:true,promotionName:'shopFreeSendGiftPart'};
    const path=action==='list'?'getActivities':({submit:'submitExportTask',poll:'queryExportTaskInfo',download:'downloadExportFile'} as any)[action]+'?actId='+value+'&type=ITEM';
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);
    try{
      const response=await fetch(base+path,{method:action==='list'?'POST':'GET',credentials:'include',signal:controller.signal,...(action==='list'?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
      if(response.status===401||/https:\/\/(?:login|passport|loginmyseller|havanalogin)\./i.test(response.url||''))throw Error('LOGIN_REQUIRED');
      if(!response.ok)throw Error('赠品只读请求失败：HTTP '+response.status);
      const received_at=new Date().toISOString();
      if(action==='download'){
        const bytes=new Uint8Array(await response.arrayBuffer());
        if(bytes.length>5*1024*1024||bytes[0]!==80||bytes[1]!==75)throw Error('赠品下载不是受支持的XLSX或超过5MB');
        let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
        return {content_base64:btoa(binary),downloaded_at:new Date().toISOString()};
      }
      const result=await response.json();
      if(/NOT_LOGIN|NEED_LOGIN|SESSION_EXPIRED|SESSION_TIMEOUT|请先登录|未登录/i.test(String(result.msgCode||'')+' '+String(result.msgInfo||'')))throw Error('LOGIN_REQUIRED');
      if(result.success!==true)throw Error('赠品查询/导出未成功：'+String(result.msgCode||'UNKNOWN').slice(0,60));
      if(action!=='list'){
        const x=result.data;
        if(!x||String(x.actId)!==String(value)||x.type!=='ITEM'||x.productName!=='itemFreeGift'||x.batchExport!==false)throw Error('赠品导出任务范围不一致');
        return {activity_id:String(x.actId),filename:String(x.fileName||'').replace(/\.xlsx$/i,'')+'.xlsx',state:x.state,current:x.current,total:x.total,created:x.created,updated:x.updated,expires:x.expireDate,received_at};
      }
      const m=result.model;
      if(!m||!Array.isArray(m.dataList)||m.curPage!==page||m.pageSize!==10||!Number.isSafeInteger(m.totalCount)||m.totalCount<0||m.totalCount>1000||!Number.isSafeInteger(m.totalPage)||typeof m.hasNextPage!=='boolean')throw Error('赠品分页元数据无效');
      const count=Math.ceil(m.totalCount/10);
      if((m.totalCount===0?![0,1].includes(m.totalPage):m.totalPage!==count)||m.hasNextPage!==(page<count)||m.dataList.length!==Math.max(0,Math.min(10,m.totalCount-(page-1)*10)))throw Error('赠品全局列表页数或行数不一致');
      const activities=m.dataList.map((x:any)=>{
        if(!/^\d{6,30}$/.test(String(x.activityId))||!Number.isSafeInteger(x.startTime)||!Number.isSafeInteger(x.endTime)||x.endTime<=x.startTime||typeof x.statusDesc?.label!=='string')throw Error('赠品活动字段变化');
        return {activity_id:String(x.activityId),name:String(x.name||'').slice(0,100),start:new Date(x.startTime).toISOString(),end:new Date(x.endTime).toISOString(),level:x.promotionLevel,promotion:x.promotionName,status:x.statusDesc.label};
      });
      const stable=(v:any):string=>Array.isArray(v)?'['+v.map(stable).join(',')+']':v!==null&&typeof v==='object'?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')+'}':JSON.stringify(v);
      const fields_sha256=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(stable(activities))))].map(x=>x.toString(16).padStart(2,'0')).join('');
      return {query:{endpoint:base+'getActivities',method:'POST',body},page,total:m.totalCount,total_pages:m.totalPage,has_next:m.hasNextPage,received_at,activities,fields_sha256};
    }finally{clearTimeout(timer);}
  }catch(error){return {collector_error:String(error).slice(0,1000)};}
}

export async function collectGiftExports(query:(action:string,value:number|string)=>Promise<any>,phaseStart:string,phaseEnd:string,wait:(ms:number)=>Promise<unknown>,progress:(value:{phase:string;done:number;total:number})=>Promise<unknown>=async()=>{}){
  const read=async(action:string,value:number|string)=>{const r=await query(action,value);if(!r||r.collector_error)throw Error(r?.collector_error||'未取得赠品只读响应');return r;};
  const pages:any[]=[],activities:any[]=[],ids=new Set<string>();let total:number|undefined;
  for(let page=1;page<=100;page++){
    const r=await read('list',page);
    if(r.page!==page||r.query?.body?.curPage!==page||r.query.body.itemIdOrName!==''||r.query.body.queryPageValid!==true||r.query.body.promotionName!=='shopFreeSendGiftPart')throw Error('赠品查询不是全局列表');
    if(total===undefined)total=r.total;if(total!==r.total)throw Error('赠品分页期间总数变化');
    for(const x of r.activities){if(ids.has(x.activity_id))throw Error('赠品列表活动ID重复');ids.add(x.activity_id);activities.push(x);}
    pages.push(r);if(!r.has_next)break;
  }
  if(activities.length!==total||pages.at(-1)?.has_next)throw Error('赠品全局列表未完整读取');
  await progress({phase:'listing',done:activities.length,total:activities.length});
  const selected=activities.filter(x=>Date.parse(x.start)<=Date.parse(phaseEnd)&&Date.parse(x.end)>=Date.parse(phaseStart));
  if(selected.length>20||selected.some(x=>x.level!==3||x.promotion!=='tmallItemFreeGift'||x.status!=='EFFECTIVE'))throw Error('本期关联赠品活动过多或含未适配的级别/状态，保留缺口');
  const exports:any[]=[];
  await progress({phase:'exporting',done:0,total:selected.length});
  for(const x of selected){
    const submitted=await read('submit',x.activity_id);let ready:any;
    for(let attempt=0;attempt<30;attempt++){
      ready=await read('poll',x.activity_id);
      if(ready.created!==submitted.created||ready.filename!==submitted.filename)throw Error('赠品导出任务被替换，不能混用');
      if(ready.state==='COMPLETED')break;
      if(!['SUBMITTED','RUNNING','PROCESSING'].includes(ready.state))throw Error('赠品导出任务失败或状态未适配');
      await wait(1000);
    }
    if(ready.state!=='COMPLETED'||ready.current!==ready.total||!Number.isSafeInteger(ready.expires)||ready.expires<=Date.now())throw Error('赠品导出未完成或已过期');
    // The seller server can be slightly ahead of this PC. Wait for real time;
    // do not forge a later download timestamp or relax backend chronology checks.
    if(!Number.isSafeInteger(ready.created)||!Number.isSafeInteger(ready.updated)||ready.updated<ready.created)throw Error('赠品任务时间无效');
    const ahead=ready.updated-Date.now();
    if(ahead>5000)throw Error('后台赠品任务时间领先本机超过5秒，请核对本机时间后重试');
    if(ahead>0)await wait(ahead+100);
    exports.push({...ready,...await read('download',x.activity_id)});
    await progress({phase:'exporting',done:exports.length,total:selected.length});
  }
  // Detect changes during export, including activity edits without a count change.
  const after:any[]=[];
  for(let page=1;page<=pages.length;page++){after.push(await read('list',page));await progress({phase:'verifying',done:page,total:pages.length});}
  if(after.some((r,i)=>r.total!==pages[i].total||r.fields_sha256!==pages[i].fields_sha256))throw Error('赠品活动在导出期间变化，请重新核验');
  return {pages,after_pages:after,exports};
}

import {collectorContext,submitCapture,submitCouponReview,finishCollector} from '../brand-capture.js';
import {couponId,assertCompleteCapture,couponReviewPacket,sameRawRecords,assertRapidoCouponIdentity} from './collector.js';
import {couponStorage} from './storage.js';
const HOME='https://innoadmin.innourl.cn/inno/bonus.php?from=pre';
const states=new Map();
function createCollector(tid){
  let job,busy=false,loaded,commands=Promise.resolve();
  const ALARM='p4-coupon:'+tid;
  const empty=()=>({id:tid,createdAt:new Date().toISOString(),mode:'idle',phase:'准备就绪',records:[],queue:[],issues:[],visited:[],discovered:[],paginationComplete:false,nextUrl:null,total:null,current:'',listTab:null,detailTab:null,logs:[],limit:0,processed:0,retryQueue:null,uploadState:'NOT_SENT'});
  async function load(){
    if(!loaded)loaded=couponStorage.get('platform:'+tid).then(v=>{job=v['platform:'+tid]||empty();if(job.mode==='running'){job.mode='paused';job.phase='浏览器已恢复，请确认登录后继续';}if(job.uploadState==='SENDING')job.uploadState='UNKNOWN';});
    await loaded;
  }
  async function save(){await couponStorage.set({['platform:'+tid]:structuredClone(job)});}
  function log(text){job.logs.unshift(new Date().toLocaleTimeString('zh-CN')+' '+text);job.logs=job.logs.slice(0,80);}
  const identity=couponId;
  async function context(){
    const current=await collectorContext('rapido',tid);
    if(current.operation!=='coupon'||!Array.isArray(current.coupon_ids)||!current.coupon_ids.length)throw Error('任务不是优惠券采集');
    if(job.platform&&(job.platform.standard_sha256!==current.standard_sha256||job.platform.execution_id!==current.execution_id))throw Error('任务或执行已变化，请回原任务协调');
    job.platform=current;
    if(current.coupon_state?.capture_sha256){
      const records=current.coupon_state.records.map(row=>row.record);
      if(job.records.length&&!sameRawRecords(records,job.records))throw Error('服务端采集记录与本机检查点不同，请回原任务协调');
      if(!job.records.length)job.records=records;job.uploadState='VERIFIED';job.mode='done';job.phase='采集已回传，请按原步骤人工复核';
    }
    await save();return current;
  }
function readUrl(input){const u=new URL(input);if(u.origin!=='https://innoadmin.innourl.cn'||u.pathname!=='/inno/bonus.php'||!['','list','edit'].includes(u.searchParams.get('act')||''))throw Error('请选择优惠券列表或详情页面');return u.href;}
async function checkpointTab(kind,url){
  readUrl(url);let tab;
  if(job[kind]!=null){try{tab=await chrome.tabs.get(job[kind]);}catch{}}
  if(!tab){tab=await chrome.tabs.create({url:'about:blank',active:false});job[kind]=tab.id;await save();await new Promise(r=>setTimeout(r,150));}
  tab=await chrome.tabs.update(tab.id,{url});
  const until=Date.now()+25000;
  while(Date.now()<until){
    tab=await chrome.tabs.get(tab.id);
    if(tab.status==='complete'){
      if(tab.url?.includes('/login.php'))throw Error('登录已失效，请在正常后台标签页登录，再点击继续');
      if(tab.url){readUrl(tab.url);if(kind==='detailTab'&&couponId({url:tab.url})!==couponId({url}))throw Error('优惠券详情发生跳转，标识不一致');return tab.id;}
    }
    await new Promise(r=>setTimeout(r,200));
  }
  throw Error('页面加载超时，请检查网络后继续');
}
async function verifyPageIdentity(tabId){
  job.platform_identity=null;
  try{
  const results=await chrome.scripting.executeScript({target:{tabId},func:()=>{
    const visible=node=>!!node.getClientRects().length&&getComputedStyle(node).visibility!=='hidden';
    const subjects=[...document.querySelectorAll('.login_brand')].filter(visible);
    const actual=new URL(location.href),source=new URL(actual.origin+actual.pathname);
    for(const key of ['act','type_id']){
      const values=actual.searchParams.getAll(key);if(values.length>1)throw Error('网页身份来源参数不唯一');
      if(values.length)source.searchParams.set(key,values[0]);
    }
    return {source:'LIVE_COUPON_DOM',source_url:source.href,subject_count:subjects.length,
      subject:subjects.length===1?subjects[0].textContent.replace(/\s+/gu,' ').trim():null};
  }});
    if(results.length!==1)throw Error('当前网页主体读取结果不唯一，已停止采集');
    job.platform_identity=assertRapidoCouponIdentity(job.platform,results[0].result);
    await save();
  }catch(error){job.platform_identity=null;error.identityMismatch=true;throw error;}
}
async function readFrame(tabId,method){
  await verifyPageIdentity(tabId);
  await chrome.scripting.executeScript({target:{tabId,allFrames:true},files:['coupon/reader.js']});
  if(method==='extractForm')await chrome.scripting.executeScript({target:{tabId,allFrames:true},func:async()=>{
    if(!document.body?.innerText.includes('优惠券名称'))return;
    for(let i=0;i<30;i++){
      let changed=false;
      const containers=[document.scrollingElement,...document.querySelectorAll('*')].filter(e=>e&&e.scrollHeight>e.clientHeight+20&&(e===document.scrollingElement||/auto|scroll/.test(getComputedStyle(e).overflowY)));
      for(const e of containers){if(e.scrollTop+e.clientHeight<e.scrollHeight-3){e.scrollTop=Math.min(e.scrollTop+Math.max(600,e.clientHeight-60),e.scrollHeight);changed=true;}}
      if(!changed)return;
      await new Promise(r=>setTimeout(r,70));
    }
    throw Error('页面过长或持续加载，未确认到底部，请重试');
  }});
  const results=await chrome.scripting.executeScript({target:{tabId,allFrames:true},func:method=>{
    try{return globalThis.couponReader[method]();}catch(e){return {error:e.message};}
  },args:[method]});
  const found=results.map(x=>x.result).find(r=>method==='extractForm'?r?.fields?.['优惠券名称']:r?.entries?.length);
  if(!found&&results.some(x=>x.result?.error))throw Error(results.find(x=>x.result?.error).result.error);
  if(!found)throw Error(method==='extractForm'?'未识别优惠券详情，请检查登录状态和页面结构':'未识别商品券列表，请确认登录并进入优惠券列表');
  return found;
}

  async function collect(){
    const url=readUrl(job.nextUrl);
    if(job.visited.includes(url))throw Error('翻页入口重复，未确认完整采集');
    const tab=await checkpointTab('listTab',url),list=await readFrame(tab,'discoverList');
    const known=new Set(job.discovered),fresh=[];
    for(const entry of list.entries){readUrl(entry.url);const id=identity(entry);if(!known.has(id)){known.add(id);fresh.push(entry);}}
    if(!fresh.length)throw Error('下一页没有新的优惠券，请检查分页');
    if(list.total!=null&&(!Number.isInteger(list.total)||list.total<0||job.total!=null&&job.total!==list.total))throw Error('分页总量发生变化，请回原任务核对');
    job.discovered=[...known];job.queue.push(...fresh.filter(entry=>job.platform.coupon_ids.includes(identity(entry))));
    job.visited.push(url);job.total=list.total??job.total;job.nextUrl=list.next?readUrl(list.next):null;
    job.paginationComplete=!job.nextUrl;log(`已读取第 ${job.visited.length} 页`);await save();
  }
  async function detail(entry){
    job.current=entry.number||entry.name||'读取详情';await save();
    const tab=await checkpointTab('detailTab',entry.url),r=await readFrame(tab,'extractForm');
    return {url:entry.url,number:entry.number||'',fields:r.fields,publicationStatus:entry.publicationStatus||'',warnings:r.warnings||[],pageSchema:(r.pageSchema||[]).map(x=>({label:x.label}))};
  }
  async function upload(){
    const current=await context();if(job.uploadState==='VERIFIED')return;
    if(job.uploadState==='UNKNOWN'||job.uploadState==='SENDING')throw Error('上次上传结果未确认，请回原任务协调，不能自动重传');
    const raw=assertCompleteCapture(job,current.coupon_ids);
    let tab;try{if(job.detailTab!=null)tab=await chrome.tabs.get(job.detailTab);}catch{}
    if(!tab)await checkpointTab('detailTab',raw.records.at(-1).url);
    await verifyPageIdentity(job.detailTab);
    raw.platform_identity=job.platform_identity;
    job.uploadState='SENDING';await save();
    try{const receipt=await submitCapture(current,raw);job.receipt=receipt;job.uploadState='VERIFIED';job.phase='采集已回传，请按原步骤人工复核';await context();}
    catch(error){job.uploadState='UNKNOWN';throw error;}finally{await save();}
  }
  async function pump(){
    if(busy||job.mode!=='running')return;busy=true;
    try{
      while(job.mode==='running'){
        if(job.limit>0&&job.processed>=job.limit){job.mode='paused';job.phase='本次提取结束，可以继续';break;}
        const queue=job.retryQueue||job.queue;
        if(!queue.length){
          if(job.retryQueue){job.retryQueue=null;continue;}
          if(job.nextUrl){await collect();continue;}
          job.mode='done';job.phase=job.issues.length?'遍历结束，请重试失败项':'全部读取完成';await save();
          await upload();break;
        }
        const entry=queue[0];
        try{const record=await detail(entry);job.records=job.records.filter(r=>identity(r)!==identity(entry));job.records.push(record);job.issues=job.issues.filter(i=>identity(i.entry)!==identity(entry));}
        catch(error){if(error.identityMismatch||/登录|加载超时|No tab|页面过长|网络/.test(error.message))throw error;job.issues=job.issues.filter(i=>identity(i.entry)!==identity(entry));job.issues.push({entry,error:error.message});}
        queue.shift();job.processed++;job.current='';await save();await new Promise(r=>setTimeout(r,300));
      }
    }catch(error){job.mode='paused';job.phase=error.message;log(error.message);}
    finally{busy=false;job.current='';await save();if(job.mode!=='running')await chrome.alarms.clear(ALARM);}
  }
  async function handle(msg){
    await load();
    if(msg.type==='PAUSE'){job.mode='paused';job.phase='已暂停';await save();return {ok:true};}
    if(msg.type==='STATE'){
      if(!job.finished)await context();
      const state={...job,rules:job.platform.coupon_state?.rules||{},reviews:job.platform.coupon_state?.reviews||{},coupon_review_revision:job.platform.coupon_state?.revision,busy};
      const ids=job.platform.coupon_ids,reviews=state.reviews;
      if(!job.finished&&!busy&&job.uploadState==='VERIFIED'&&ids.every(id=>['passed','problem'].includes(reviews[id]?.status))){
        await finishCollector(job.platform);job.finished=true;await save();state.finished=true;
      }
      return state;
    }
    if(msg.type==='OPEN'){await context();await chrome.tabs.create({url:HOME});return {ok:true};}
    if(msg.type==='SAVE_REVIEW'){
      if(job.finished)throw Error('人工复核已完成，请从中台查看或协调原任务');
      if(busy)throw Error('请等待当前采集结束');
      if(msg.jobId&&msg.jobId!==job.id)throw Error('任务已切换');
      const current=await context(),packet=couponReviewPacket(current,msg);
      const receipt=await submitCouponReview(current,packet);await context();return receipt;
    }
    if(['START','RESUME','RETRY'].includes(msg.type)){
      if(busy||job.mode==='running')throw Error('已有采集任务正在运行');
      await context();
      if(job.uploadState==='VERIFIED')throw Error('采集已回传，请完成人工复核');
      if(['SENDING','UNKNOWN'].includes(job.uploadState))throw Error('上传结果未确认，请回原任务协调');
      const limit=Number(msg.limit??0);if(!Number.isInteger(limit)||limit<0)throw Error('数量必须为非负整数');
      if(msg.type==='RETRY'){if(!job.issues.length)throw Error('没有失败项');job.retryQueue=job.issues.map(i=>i.entry);}
      if(!job.visited.length&&!job.queue.length)job.nextUrl=HOME;
      job.limit=limit;job.processed=0;job.mode='running';job.phase='提取中';await save();
      await chrome.alarms.create(ALARM,{periodInMinutes:0.5});void pump();return {ok:true};
    }
    throw Error('平台任务只支持采集和人工复核，参考规则由中台保存');
  }
  return {run(msg){const result=commands.then(()=>handle(msg));commands=result.catch(()=>{});return result;}};
}
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if(sender.id!==chrome.runtime.id||!sender.url?.startsWith(chrome.runtime.getURL('')))return;
  let tid;try{tid=new URL(sender.url).searchParams.get('p4_task');}catch{return;}
  if(!tid||msg?.target!=='p4-collector'&&msg?.channel!=='coupon')return;
  const execute=async()=>{
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(tid)||msg.task_id&&msg.task_id!==tid)throw Error('任务归属不一致');
    if(!states.has(tid))states.set(tid,createCollector(tid));
    return states.get(tid).run(msg);
  };
  execute().then(value=>reply({ok:true,value}),error=>reply({ok:false,error:error.message}));return true;
});
chrome.alarms.onAlarm.addListener(alarm=>{
  // Suspension always preserves a checkpoint; explicit resume revalidates the lease.
  if(alarm.name.startsWith('p4-coupon:'))void chrome.alarms.clear(alarm.name);
});

import './collector-worker.js';
import {couponStorage} from './storage.js';
import {recordKey,recordFingerprint,ruleFingerprint,RULE_FIELDS} from './review.js';
import {referenceRules as resolveReferences} from './reference.js';
import {DiskTask,diskHistory,readDiskResult} from '../native-records.js';
import {timeReviewSnapshot} from './time-review.js';
const HOME='https://innoadmin.innourl.cn/inno/bonus.php?from=pre';
const ALARM='coupon-extraction';
let job,loaded,busy=false;
let reviewWrites=Promise.resolve();
let nativeWrites=Promise.resolve();
function persistReview(action){const next=reviewWrites.then(action);reviewWrites=next.catch(()=>{});return next;}
const empty=()=>({id:crypto.randomUUID(),createdAt:new Date().toISOString(),mode:'idle',phase:'准备就绪',records:[],queue:[],issues:[],visited:[],nextUrl:null,total:null,current:'',listTab:null,detailTab:null,logs:[],limit:0,processed:0,retryQueue:null});
async function load(){if(!loaded)loaded=couponStorage.get('job').then(v=>job=v.job||empty());await loaded;return job;}
async function ensureDiskJob(){if(!job.diskManifest){const stored=await couponStorage.get('referenceRules');const task=await DiskTask.create('coupon',{}, {rules:resolveReferences(stored.referenceRules),jobId:job.id});job.diskManifest=task.manifest;}}
function log(text){job.logs.unshift(new Date().toLocaleTimeString('zh-CN')+' '+text);job.logs=job.logs.slice(0,80);}
async function save(overrides={}){
  await couponStorage.set({job});
  if(job.diskManifest){
    const snapshot=structuredClone(job),stored={...await couponStorage.get(['referenceRules','reviews']),...overrides};
    const write=nativeWrites.catch(()=>{}).then(async()=>{
      const task=DiskTask.from(snapshot.diskManifest);
      await task.event('任务状态',{mode:snapshot.mode,phase:snapshot.phase,current:snapshot.current,latestLog:snapshot.logs[0]||'',records:snapshot.records.length});
      await task.captured(snapshot.records,snapshot.mode==='done');
      await task.checkpoint({...snapshot,timeReview:timeReviewSnapshot(snapshot.records),rules:resolveReferences(stored.referenceRules),reviews:stored.reviews?.[snapshot.id]||{}});
    });nativeWrites=write.catch(()=>{});
    try{await write;}catch(error){job.mode='paused';job.phase='磁盘日志未保存：'+error.message;await couponStorage.set({job});throw error;}
  }
  await chrome.action.setBadgeText({text:job.mode==='running'?String(job.records.length):job.mode==='paused'?'暂停':''});
}
export function readUrl(input){const u=new URL(input);if(u.origin!=='https://innoadmin.innourl.cn'||u.pathname!=='/inno/bonus.php'||!['','list','edit'].includes(u.searchParams.get('act')||''))throw Error('请选择优惠券列表或详情页面');return u.href;}
const identity=e=>new URL(e.url).searchParams.get('type_id')||e.url;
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
      if(tab.url && new URL(tab.url).pathname==='/inno/bonus.php')return tab.id;
    }
    await new Promise(r=>setTimeout(r,200));
  }
  throw Error('页面加载超时，请检查网络后继续');
}
async function readFrame(tabId,method){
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
  if(!found)throw Error(method==='extractForm'?'未识别优惠券详情，请检查登录状态和页面结构':'未识别商品券列表，请确认登录并进入优惠券列表');
  return found;
}
async function collect(){
  const url=readUrl(job.nextUrl);
  if(job.visited.includes(url))throw Error('翻页入口重复，已停止，避免漏读');
  const tab=await checkpointTab('listTab',url),list=await readFrame(tab,'discoverList');
  const known=new Set([...job.records,...job.queue,...job.issues.filter(x=>x.entry).map(x=>x.entry)].map(identity));
  const fresh=[];
  for(const e of list.entries){readUrl(e.url);if(!known.has(identity(e))){fresh.push(e);known.add(identity(e));}}
  if(!fresh.length)throw Error('下一页没有新的优惠券，请检查分页，未标记全量完成');
  job.queue.push(...fresh);job.visited.push(url);job.total=list.total??job.total;
  job.nextUrl=list.next?readUrl(list.next):null;
  log(`第 ${job.visited.length} 页，发现 ${fresh.length} 张券`);await save();
}
async function detail(entry){
  job.current=entry.number||entry.name||'读取详情';await save();
  const id=await checkpointTab('detailTab',entry.url),r=await readFrame(id,'extractForm');
  return {url:entry.url,number:entry.number||'',fields:r.fields,publicationStatus:entry.publicationStatus||'',warnings:r.warnings||[],pageSchema:(r.pageSchema||[]).map(x=>({label:x.label}))};
}
async function pump(){
  await load();if(busy||job.mode!=='running')return;busy=true;
  try{
    while(job.mode==='running'){
      if(job.limit>0&&job.processed>=job.limit){job.mode='paused';job.phase='本次提取结束，可以继续';break;}
      const queue=job.retryQueue||job.queue;
      if(!queue.length){
        if(!job.retryQueue&&job.nextUrl){await collect();continue;}
        if(!job.retryQueue&&job.total!=null&&job.records.length+job.issues.length!==job.total)throw Error(`数量不一致：后台 ${job.total}，已读 ${job.records.length}，失败 ${job.issues.length}`);
        job.mode='done';job.phase=job.issues.length?'遍历结束，请检查失败项':job.retryQueue?'重试完成':'全部读取完成';job.retryQueue=null;break;
      }
      const entry=queue[0];
      try{
        const r=await detail(entry);job.records=job.records.filter(x=>identity(x)!==identity(entry));job.records.push(r);
        job.issues=job.issues.filter(x=>identity(x.entry)!==identity(entry));log('已读取：'+r.fields['优惠券名称']);
      }catch(e){
        if(/登录|加载超时|No tab|页面过长|网络/.test(e.message))throw e;
        job.issues=job.issues.filter(x=>identity(x.entry)!==identity(entry));job.issues.push({entry,error:e.message});log('失败：'+entry.number+' '+e.message);
      }
      queue.shift();job.processed++;job.current='';await save();
      await new Promise(r=>setTimeout(r,300));
    }
  }catch(e){job.mode='paused';job.phase=e.message;log(e.message);}
  finally{busy=false;job.current='';if(job.mode==='paused'&&job.phase==='正在完成当前券后暂停')job.phase='已暂停';await save().catch(()=>{});if(job.mode!=='running')await chrome.alarms.clear(ALARM);}
}
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if(sender.url&&new URL(sender.url).searchParams.has('p4_task'))return;
  if(msg?.channel!=='coupon'||sender.id!==chrome.runtime.id||!sender.url?.startsWith(chrome.runtime.getURL('coupon/')))return;
  (async()=>{
    await load();
    if(msg.type==='STATE'){
      const stored=await couponStorage.get(['referenceRules','reviews']);
      return {...job,rules:resolveReferences(stored.referenceRules),reviews:stored.reviews?.[job.id]||{},busy};
    }
    if(msg.type==='HISTORY'){
      let nativeError;
      try{
        const entries=await diskHistory('coupon');
        if(entries.length)return await Promise.all(entries.map(async entry=>{
          try{return {...await readDiskResult(entry),diskManifest:entry};}
          catch(error){return {id:entry.task_id,phase:'记录不完整：'+error.message,records:[],logs:[],rules:{},reviews:{},diskManifest:entry};}
        }));
      }catch(error){nativeError=error;}
      const {history=[],lastJob,reviews={},referenceRules}=await couponStorage.get(['history','lastJob','reviews','referenceRules']);
      const items=[...history];
      if(lastJob&&!items.some(item=>item.id===lastJob.id))items.unshift(lastJob);
      if(!items.length&&nativeError)throw nativeError;
      return items.map(item=>({...item,legacy:true,rules:item.rules||resolveReferences(referenceRules),reviews:reviews[item.id]||item.reviews||{}}));
    }
    if(msg.type==='SAVE_RULES')return persistReview(async()=>{
      if(typeof msg.scope!=='string'||!msg.scope||msg.scope.length>100)throw Error('请选择规则适用范围');
      const allowed=new Set([...RULE_FIELDS,...job.records.flatMap(r=>Object.entries(r.fields).filter(([,v])=>v==='是'||v==='否').map(([k])=>k))]);
      const values={};
      for(const [field,value] of Object.entries(msg.values||{})){
        if(!allowed.has(field)||!['是','否',''].includes(value))throw Error('参考规则内容无效');
        values[field]=value;
      }
      await ensureDiskJob();
      const {referenceRules={}}=await couponStorage.get('referenceRules');
      referenceRules[msg.scope]=values;log('已保存参考规则：'+msg.scope);await save({referenceRules});await couponStorage.set({referenceRules});return {ok:true};
    });
    if(msg.type==='SAVE_REVIEW')return persistReview(async()=>{
      if(msg.jobId!==job.id)throw Error('任务已切换，请重新打开这张券');
      const record=job.records.find(r=>recordKey(r)===msg.key);if(!record)throw Error('没有找到这张优惠券');
      if(!['pending','passed','problem'].includes(msg.status))throw Error('复核状态无效');
      const {reviews={},referenceRules}=await couponStorage.get(['reviews','referenceRules']);
      if(msg.data!==recordFingerprint(record)||msg.rules!==ruleFingerprint(record,resolveReferences(referenceRules)))throw Error('内容或参考规则已更新，请查看最新提示后重新确认');
      await ensureDiskJob();
      reviews[job.id]??={};reviews[job.id][msg.key]={status:msg.status,note:String(msg.note||'').slice(0,3000),data:msg.data,rules:msg.rules};
      log(`人工复核：${record.number||record.fields['优惠券名称']} · ${{pending:'待复核',passed:'通过',problem:'有问题'}[msg.status]}，备注已保存`);await save({reviews});await couponStorage.set({reviews});return {ok:true};
    });
    if(msg.type==='OPEN'){await chrome.tabs.create({url:HOME});log('已打开优惠券后台登录页');await save();return {ok:true};}
    if(msg.type==='RESET'){
      if(busy||job.mode==='running')throw Error('请先暂停，等待当前券读取结束');
      for(const id of [job.listTab,job.detailTab])if(id!=null)await chrome.tabs.remove(id).catch(()=>{});
      const {history=[],reviews={},referenceRules}=await couponStorage.get(['history','reviews','referenceRules']);
      const snapshot={...job,archivedAt:new Date().toISOString(),rules:resolveReferences(referenceRules),reviews:reviews[job.id]||{}};
      await couponStorage.set({lastJob:snapshot,history:[snapshot,...history.filter(item=>item.id!==job.id)]});job=empty();log('已新建任务，旧进度已备份');await save();return {ok:true};
    }
    if(msg.type==='RESTORE'){
      if(busy||job.mode==='running')throw Error('请先暂停任务');
      const previous=(await couponStorage.get('lastJob')).lastJob;if(!previous)throw Error('没有上次任务备份');
      job={...previous,mode:'paused',phase:'已恢复上次任务',listTab:null,detailTab:null};log('已恢复上次任务');await save();return {ok:true};
    }
    if(msg.type==='PAUSE'){job.mode='paused';job.phase=busy?'正在完成当前券后暂停':'已暂停';log(job.phase);await save();return {ok:true};}
    if(msg.type==='START'||msg.type==='RETRY'){
      if(busy||job.mode==='running')throw Error('已有提取任务正在运行');
      const limit=Number(msg.limit??0);if(!Number.isInteger(limit)||limit<0)throw Error('数量必须为非负整数，0 代表全部');
      await ensureDiskJob();
      if(msg.type==='RETRY'){
        if(!job.issues.length)throw Error('没有失败项');job.retryQueue=job.issues.map(i=>i.entry);
      }else if(job.mode==='done'&&!job.queue.length&&!job.nextUrl)throw Error('本批次已完成，请新建任务再提取');
      if(!job.visited.length&&!job.queue.length)job.nextUrl=HOME;
      job.limit=limit;job.processed=0;job.mode='running';job.phase='提取中';log(`${msg.type==='RETRY'?'重试失败项':'开始 / 继续提取'}：${limit?limit+' 张':'全部'}`);await save();
      await chrome.alarms.create(ALARM,{periodInMinutes:0.5});void pump();return {ok:true};
    }
    throw Error('未知操作');
  })().then(value=>reply({ok:true,value}),e=>reply({ok:false,error:e.message}));return true;
});
chrome.alarms.onAlarm.addListener(a=>{if(a.name===ALARM)void pump();});
chrome.runtime.onStartup.addListener(()=>{void (async()=>{await load();if(job.mode==='running'){job.mode='paused';job.phase='浏览器已重启，请确认登录后继续';await save();}})();});
// Recover an unfinished step if the service worker was suspended between pages.
void (async()=>{await load();if(job.mode==='running'){await chrome.alarms.create(ALARM,{periodInMinutes:0.5});void pump();}})();

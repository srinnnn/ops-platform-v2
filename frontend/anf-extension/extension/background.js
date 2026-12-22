'use strict';

const desk = 'https://rscsiyu-sit.baozun.com';
const pioneer = 'https://pioneer.baozun.com';
const desks = new Map();
let active;
const waiting = new Map();
let last = {stage:'IDLE'};
const pause = ms => new Promise(resolve => setTimeout(resolve,ms));

function valid(b) {
  return ['ANF','HCO'].includes(b?.brand) &&
    typeof b.activity_id === 'string' && /^P\d{1,79}$/.test(b.activity_id) &&
    typeof b.preparation_id === 'string' && /^[\w-]{1,128}$/.test(b.preparation_id) &&
    typeof b.preview_sha256 === 'string' && /^[a-f0-9]{64}$/.test(b.preview_sha256);
}
function same(b,j) {
  return ['brand','activity_id','preparation_id','preview_sha256'].every(k=>b[k]===j?.[k]);
}
function tabMessage(id,message) {
  return chrome.tabs.sendMessage(id,message,{frameId:0});
}
async function rpc(task,op,extra={},verifyClaim=true) {
  const {brand,activity_id,preparation_id,preview_sha256}=task.binding;
  const body={activity_id,preparation_id,preview_sha256,...extra};
  if (task.claim && verifyClaim) body.claim_id=task.claim;
  const ids=[...new Set([task.deskId,...desks.keys()])];
  for (const id of ids) {
    // Read-only availability probe. Never repeat an uncertain write on another tab.
    const live=await tabMessage(id,{kind:'available'}).catch(()=>null);
    if (!live?.ok) {desks.delete(id);continue;}
    task.deskId=id;
    const reply=await tabMessage(id,{kind:'rpc',brand,op,body});
    if (reply?.ok && same(task.binding,reply.job)) return reply.job;
    throw Object.assign(Error('中台未确认本次操作，请在原任务查看状态。'), {status:reply?.status});
  }
  throw Error('请保留已登录的中台工作台。');
}
async function claim(task) {
  const queued=await rpc(task,'get');
  if (queued.status!=='QUEUED') throw Error('任务已处理，请查看原任务。');
  task.claim=crypto.randomUUID().replaceAll('-','');
  try {
    const receipt=await rpc(task,'claim');
    if (receipt.claim_id===task.claim && receipt.status==='RUNNING') return;
  } catch { /* Confirm the same claim through GET only. */ }
  if ((await rpc(task,'get')).status!=='RUNNING') throw Error('未确认接单。');
}
async function findPioneer(task) {
  const pages=await chrome.tabs.query({url:pioneer+'/*'});
  for (const tab of pages) {
    if (tab.discarded || tab.status==='loading') continue;
    const reply=await tabMessage(tab.id,{kind:'check',brand:task.binding.brand,
      activityId:task.binding.activity_id}).catch(()=>null);
    if (reply?.ready) return tab.id;
    if (reply?.denied) throw Error(reply.message);
  }
}
function status(task,stage,detail={}) {
  if (active!==task) return;
  last={brand:task.binding.brand,activityId:task.binding.activity_id,stage,...detail};
}
async function locate(task) {
  status(task,'CHECK_LOGIN');
  for (;;) {
    task.control.signal.throwIfAborted();
    const tab=await findPioneer(task);
    if (tab!==undefined) {
      status(task,'ACTIVITY');
      return tab;
    }
    status(task,'LOGIN_REQUIRED');
    await pause(5000);
  }
}
chrome.runtime.onMessage.addListener((m,sender,reply)=>{
  if (sender.id!==chrome.runtime.id) return;
  if (!sender.tab && m?.kind==='status') {
    chrome.tabs.query({url:pioneer+'/*'}).then(pages=>reply({...last,
      deskOnline:desks.size>0,pioneerOpen:pages.some(page=>!page.discarded)}));
    return true;
  }
  if (!sender.tab && m?.kind==='show-desk') {
    showDesk().then(ok=>reply({ok}),()=>reply({ok:false}));
    return true;
  }
  if (!sender.tab || sender.frameId!==0 || sender.origin!==desk || !sender.url?.startsWith(desk+'/')) return;
  const deskId=sender.tab.id;
  if (m?.kind==='tb-weekly') {
    if (!weeklyJob(m.job)) return;
    channelRead(m.job).then(reply,()=>reply({status:'UNAVAILABLE'}));
    return true;
  }
  if (m?.kind==='desk-online') {desks.set(deskId,true);reply({ok:true});return;}
  if (m?.kind!=='start' || !valid(m.binding)) return;
  if (active) {
    const key=m.binding.preparation_id;
    if (active.binding.preparation_id===key) {
      reply({ok:same(m.binding,active.binding) && active.confirmed===true});
      return;
    }
    if (!waiting.has(key)) waiting.set(key,{binding:m.binding,deskId});
    reply({ok:same(m.binding,waiting.get(key).binding)});
    return;
  }
  receive({binding:m.binding,deskId},reply);
  return true;
});
function receive(next,reply=()=>{}) {
  const task=active={...next,control:new AbortController()};
  claim(task).then(()=>{
    task.confirmed=true;
    reply({ok:true});
    return run(task);
  },()=>{reply({ok:false});status(task,'UNCONFIRMED');}).finally(()=>{
    if (active!==task) return;
    active=undefined;
    const first=waiting.values().next().value;
    if (first) {
      waiting.delete(first.binding.preparation_id);
      receive(first);
    }
  });
}
chrome.tabs.onRemoved.addListener(id=>desks.delete(id));
chrome.tabs.onUpdated?.addListener((id,change)=>{
  if (change.status==='loading') desks.delete(id);
});

async function showDesk() {
  for (const id of desks.keys()) {
    if (!(await tabMessage(id,{kind:'available'}).catch(()=>null))?.ok) {
      desks.delete(id);
      continue;
    }
    const tab=await chrome.tabs.update(id,{active:true});
    await chrome.windows.update(tab.windowId,{focused:true});
    return true;
  }
  return false;
}

function collect(task,id) {
  return new Promise((resolve,reject)=>{
    const port=chrome.tabs.connect(id,{name:'review',frameId:0});
    const signal=task.control.signal;
    const stop=()=>{port.disconnect();reject(Error('任务已停止。'));};
    signal.addEventListener('abort',stop,{once:true});
    port.onDisconnect.addListener(()=>{
      signal.removeEventListener('abort',stop);
      reject(Object.assign(Error('先锋连接中断。'),{reconnect:true}));
    });
    port.onMessage.addListener(m=>{
      if (signal.aborted) return;
      if (m.kind==='progress') {
        if (Number.isInteger(m.read) && Number.isInteger(m.total) && m.read<=m.total && m.read>0) {
          status(task,'READ',{read:m.read,total:m.total});
          if (m.read>task.read) {task.read=m.read;task.total=m.total;}
        }
        return;
      }
      signal.removeEventListener('abort',stop);
      port.disconnect();
      if (m.kind==='result' && m.capture) resolve(m.capture);
      else reject(Object.assign(Error('活动采集未能完成。'),{reconnect:m.login===true}));
    });
    port.postMessage({brand:task.binding.brand,activityId:task.binding.activity_id});
  });
}

async function run(task) {
  let finishing=false;
  let pending;
  task.read=0;
  // If the sending tab closes, confirm ownership on another desk before proceeding.
  const reportProgress=async data=>{
    try { return await rpc(task,'progress',data); }
    catch(error) {
      if (error?.status) throw error;
      return rpc(task,'get');
    }
  };
  const heartbeat=()=>{
    if (pending || finishing || task.control.signal.aborted) return;
    const data=task.read?{read:task.read,total:task.total}:{};
    pending=reportProgress({stage:last.stage,...data}).then(job=>{
      if (job.status!=='RUNNING') task.control.abort();
    }).catch(()=>task.control.abort()).finally(()=>{pending=undefined;});
  };
  const interval=setInterval(heartbeat,10000);
  const deadline=setTimeout(()=>task.control.abort(),18*60000);
  try {
    let capture;
    for (let attempt=0;attempt<2;attempt++) {
      const id=await locate(task);
      task.control.signal.throwIfAborted();
      try { capture=await collect(task,id); break; }
      catch(e) { if (attempt || !e.reconnect) throw e; }
    }
    clearInterval(interval);
    await pending;
    task.control.signal.throwIfAborted();
    if (!capture?.evidence || capture.brand!==task.binding.brand ||
        capture.activity_id!==task.binding.activity_id || task.total && capture.total!==task.total) {
      throw Error('采集与任务不匹配。');
    }
    status(task,'VERIFY',{read:capture.total,total:capture.total});
    const current=await reportProgress({stage:'VERIFY',read:capture.total,total:capture.total});
    if (current.status!=='RUNNING') throw Error('核对已停止。');
    task.control.signal.throwIfAborted();
    finishing=true;
    status(task,'UPLOAD',{read:capture.total,total:capture.total});
    let receipt;
    try {receipt=await rpc(task,'finish',{capture});}
    catch {receipt=await rpc(task,'get',{},false);}
    if (receipt.status==='CANCELLED') {status(task,'CANCELLED');return;}
    if (receipt.status!=='COMPLETED' || receipt.total!==capture.total) throw Error('未确认回传。');
    status(task,'COMPLETED',{read:receipt.read,total:receipt.total});
  } catch {
    clearInterval(interval);
    await pending;
    if (!finishing) {
      const state=await rpc(task,'get',{},false).catch(()=>null);
      if (state?.status==='CANCELLED') {status(task,'CANCELLED');return;}
      if (state?.status==='FAILED') {status(task,'FAILED');return;}
      if (state?.status==='RUNNING') {
        const saved=await rpc(task,'fail',{stage:'FAILED'}).catch(()=>null);
        if (saved?.status==='FAILED') {status(task,'FAILED');return;}
      }
    }
    status(task,'UNCONFIRMED');
  } finally {
    clearInterval(interval);
    clearTimeout(deadline);
    task.control.abort();
  }
}

// Only the authenticated Portal can ask for a complete, already closed week.
function weeklyJob(job) {
  if (!job || !/^[\w-]{1,128}$/.test(job.brand_id || '') ||
      typeof job.employee_id!=='string' || !job.employee_id || job.start<'1900-01-07' || job.project!=='ToryBurch线上精品店' || !['uv','paid'].includes(job.kind) ||
      !/^tb-week-[0-9a-f]{32}$/.test(job.task_id) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(job.start) || !/^\d{4}-\d{2}-\d{2}$/.test(job.end)) return false;
  const start = new Date(job.start+'T00:00:00Z');
  return start.getUTCDay()===0 && start.toISOString().slice(0,10)===job.start &&
    new Date(start.getTime()+6*86400000).toISOString().slice(0,10)===job.end &&
    Date.parse(job.end+'T00:00:00+08:00')+86400000<=Date.now();
}
async function channelRead(job) {
  const candidates=await chrome.tabs.query({url:'https://youshu.tencent.com/dc/auto/report/page*'});
  const check=id=>chrome.tabs.sendMessage(id,{kind:'tb-scope'},{frameId:0}).catch(()=>null);
  let other=false,reopen=false;
  for (const tab of candidates) {
    if (tab.discarded || !tab.id) continue;
    const before=await check(tab.id);
    if (!before || before.status!=='OK') {
      if (before?.status==='STORE') other=true;
      if (before?.status==='REOPEN') reopen=true;
      continue;
    }
    const result=await chrome.tabs.sendMessage(tab.id,{kind:'tb-source',job}).catch(()=>null);
    if (!result) continue;
    if (result.status!=='OK') return result;
    const after=await check(tab.id);
    if (after?.status!=='OK' || after.stamp!==before.stamp) return {status:'STORE'};
    return result;
  }
  return {status:reopen?'REOPEN':other?'STORE':'LOGIN'};
}

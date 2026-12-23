'use strict';

const desk = 'https://rscsiyu-sit.baozun.com';
const pioneer = 'https://pioneer.baozun.com';
const desks = new Map();
let active;
const waiting = new Map();
// Both paths use the same service worker. A pending claim is protected until
// its final receipt, including the hand-off to the next queued activity.
export const activityGate = {
  readers: new Set(),
  changing: false,
  detach() {
    this.abortDevice?.();
    desks.clear();
    waiting.clear();
    last={stage:'IDLE'};
    if(active){
      active.detached=true;
      active.control.abort();
    }
  },
  clear() {
    if (active) return;
    waiting.clear();
    last={stage:'IDLE'};
  }
};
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
async function preflight({requestId,brand,activityId}) {
  const pages=await chrome.tabs.query({url:pioneer+'/*'});
  for (const tab of pages) {
    if (tab.discarded || tab.status==='loading') continue;
    const check=await tabMessage(tab.id,{kind:'preflight',requestId,brand,activityId}).catch(()=>null);
    if (!check) continue;
    if (check.requestId!==requestId || check.brand!==brand || check.activityId!==activityId ||
        !['MATCH','BRAND_MISMATCH','TERMINATED','LOGIN_REQUIRED','UNVERIFIED'].includes(check.code)) return 'UNVERIFIED';
    return check.code;
  }
  return 'PIONEER_REQUIRED';
}
async function rpc(task,op,extra={},verifyClaim=true) {
  if (task.detached) throw Error('中台登录已失效。');
  const {brand,activity_id,preparation_id,preview_sha256}=task.binding;
  const body={activity_id,preparation_id,preview_sha256,...extra};
  if (task.claim && verifyClaim) body.claim_id=task.claim;
  const ids=[...new Set([task.deskId,...desks.keys()])];
  for (const id of ids) {
    // Read-only availability probe. Never repeat an uncertain write on another tab.
    const live=await tabMessage(id,{kind:'available'}).catch(()=>null);
    if (!live?.ok) {desks.delete(id);continue;}
    if (task.detached) throw Error('中台登录已失效。');
    task.deskId=id;
    const reply=await tabMessage(id,{kind:'rpc',brand,op,body});
    if (task.detached) throw Error('中台登录已失效。');
    if (reply?.ok && same(task.binding,reply.job)) return reply.job;
    throw Object.assign(Error('中台未确认本次操作，请在原任务查看状态。'), {status:reply?.status});
  }
  throw Error('请保留已登录的中台工作台。');
}
async function claim(task) {
  const queued=await rpc(task,'get');
  if (queued.status!=='QUEUED' || queued.scheduled_for) throw Error('任务已处理，请查看原任务。');
  task.claim=crypto.randomUUID().replaceAll('-','');
  try {
    const receipt=await rpc(task,'claim');
    if (receipt.claim_id===task.claim && receipt.status==='RUNNING') return;
  } catch { /* Confirm the same claim through GET only. */ }
  if ((await rpc(task,'get')).status!=='RUNNING') throw Error('未确认接单。');
}
async function findPioneer(task) {
  task.pioneerId=undefined;
  task.platformState='waiting';
  const pages=await chrome.tabs.query({url:pioneer+'/*'});
  for (const tab of pages) {
    if (tab.discarded || tab.status==='loading') continue;
    const reply=await tabMessage(tab.id,{kind:'check',brand:task.binding.brand,
      activityId:task.binding.activity_id}).catch(()=>null);
    if (reply?.ready) {
      task.pioneerId=tab.id;
      task.platformState='connected';
      return tab.id;
    }
    if (reply?.ready===false) task.platformState='signedOut';
    if (reply?.denied) throw Error(reply.message);
  }
}
function platforms(pages) {
  if (!active?.confirmed || active.detached || active.control.signal.aborted || !active.platformState) return [];
  const available=pages?.filter(tab=>!tab.discarded);
  let state=active.platformState;
  if (!available) state='unknown';
  else if (!available.length) state='offline';
  else if (state==='connected' && !available.some(tab=>tab.id===active.pioneerId && tab.status!=='loading')) state='waiting';
  return [{name:'Pioneer',state}];
}
function status(task,stage,detail={}) {
  if (active!==task || task.detached) return;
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
  if (!sender.tab && sender.url!==chrome.runtime.getURL('popup.html')) return;
  if (m?.kind==='bape-setup' && typeof activityGate.bapeSetup==='function') {
    if (sender.tab) {
      if (sender.frameId!==0 || sender.origin!==desk || !sender.url?.startsWith(desk+'/') ||
        !Number.isInteger(sender.tab.id) || sender.tab.pendingUrl || Object.keys(m).length!==2 ||
        typeof m.requestId!=='string' || !/^[a-f0-9]{32}$/.test(m.requestId)) return;
    } else if (Object.keys(m).length!==1) return;
    activityGate.bapeSetup(sender,m.requestId).then(reply,()=>reply({state:'unknown'}));
    return true;
  }
  if (!sender.tab && m?.kind==='status') {
    Promise.all([
      liveDesk().catch(()=>null),
      chrome.tabs.query({url:pioneer+'/*'}).catch(()=>null)
    ]).then(([id,pages])=>reply({...last,
      platforms:platforms(pages),
      deskOnline:id===null ? undefined : id!==undefined,
      pioneerOpen:pages?.some(page=>!page.discarded)}));
    return true;
  }
  if (!sender.tab && m?.kind==='show-desk') {
    showDesk().then(ok=>reply({ok}),()=>reply({ok:false}));
    return true;
  }
  if (!sender.tab || sender.frameId!==0 || sender.origin!==desk || !sender.url?.startsWith(desk+'/')) return;
  const deskId=sender.tab.id;
  if (m?.kind==='bape-options' && Object.keys(m).length===1 && Number.isInteger(deskId) && !sender.tab.pendingUrl) {
    chrome.runtime.openOptionsPage().then(()=>reply({ok:true}),()=>reply({ok:false}));
    return true;
  }
  if (m?.kind==='preflight') {
    const {requestId,brand,activityId}=m;
    if (typeof requestId!=='string' || !/^[a-f0-9]{32}$/.test(requestId) ||
        !['ANF','HCO'].includes(brand) || typeof activityId!=='string' || !/^P\d{1,79}$/.test(activityId)) return;
    const send=code=>reply({requestId,brand,activityId,code});
    preflight(m).then(send,()=>send('UNVERIFIED'));
    return true;
  }
  if (m?.kind==='desk-expired') {
    activityGate.detach();
    reply({ok:true});
    return;
  }
  if(m?.kind==='desk-owner'){
    if(typeof m.employee_id!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(m.employee_id) ||
        typeof activityGate.confirmOwner!=='function')return;
    activityGate.confirmOwner(m.employee_id).then(()=>reply({ok:true}),()=>reply({ok:false}));
    return true;
  }
  if (m?.kind==='clearance-start') {
    const validId=value=>typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
    const {brand_id,task_id,execution_id,allow_claim}=m;
    if (Object.keys(m).sort().join(',')!=='allow_claim,brand_id,execution_id,kind,task_id' || typeof allow_claim!=='boolean' ||
        ![brand_id,task_id,execution_id].every(validId) ||
        !['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef'].includes(brand_id) ||
        !Number.isInteger(deskId) || sender.tab.pendingUrl || typeof activityGate.clearance!=='function') return;
    activityGate.clearance({brand_id,task_id,execution_id,allow_claim}).then(reply,()=>reply({state:'unavailable'}));
    return true;
  }
  if (m?.kind==='clearance-source') {
    const validId=value=>typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
    const {brand_id,collection_id}=m;
    if (Object.keys(m).sort().join(',')!=='brand_id,collection_id,kind' ||
        ![brand_id,collection_id].every(validId) ||
        !['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef'].includes(brand_id) ||
        !Number.isInteger(deskId) || sender.tab.pendingUrl || typeof activityGate.clearanceSource!=='function') return;
    activityGate.clearanceSource({brand_id,collection_id}).then(reply,()=>reply({state:'unavailable'}));
    return true;
  }
  if (m?.kind==='desk-online') {desks.set(deskId,true);reply({ok:true});return;}
  if (m?.kind!=='start' || !valid(m.binding)) return;
  if (activityGate.changing || active?.detached) {reply({ok:false});return;}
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
  activityGate.readers.add(task);
  claim(task).then(()=>{
    task.confirmed=true;
    reply({ok:true});
    return run(task);
  },()=>{reply({ok:false});status(task,'UNCONFIRMED');}).finally(()=>{
    activityGate.readers.delete(task);
    if (active!==task) return;
    active=undefined;
    const first=waiting.values().next().value;
    if (first) {
      waiting.delete(first.binding.preparation_id);
      receive(first);
    }
  });
}
function forgetDesk(id) {
  if (desks.delete(id) && !desks.size) activityGate.clear();
}
chrome.tabs.onRemoved.addListener(forgetDesk);
chrome.tabs.onUpdated?.addListener((id,change)=>{
  if (change.status==='loading') forgetDesk(id);
});

async function liveDesk() {
  // A restarted worker may not have received its first workspace heartbeat yet.
  // Ask our own top-frame scripts only for a live bridge acknowledgement.
  const pages=await chrome.tabs.query({url:desk+'/*'}).catch(()=>[]);
  const candidates=new Set(desks.keys());
  for (const tab of pages) if (!tab.discarded) candidates.add(tab.id);
  if (!pages.length) {
    const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
    if (tab && !tab.discarded) candidates.add(tab.id);
  }
  return Promise.any([...candidates].map(async id=>{
    const ack=await tabMessage(id,{kind:'available'});
    if (ack?.ok!==true) throw Error('中台暂未回应');
    return id;
  })).catch(()=>undefined);
}

async function showDesk() {
  const id=await liveDesk();
  if (id===undefined) return false;
  await tabMessage(id,{kind:'history',brand:last.brand}).catch(()=>null);
  const tab=await chrome.tabs.update(id,{active:true});
  await chrome.windows.update(tab.windowId,{focused:true});
  return true;
}

function collect(task,id) {
  return new Promise((resolve,reject)=>{
    const port=chrome.tabs.connect(id,{name:'review',frameId:0});
    const signal=task.control.signal;
    const stop=()=>{port.disconnect();reject(Error('任务已停止。'));};
    signal.addEventListener('abort',stop,{once:true});
    port.onDisconnect.addListener(()=>{
      signal.removeEventListener('abort',stop);
      reject(Object.assign(Error('Pioneer 连接中断。'),{reconnect:true}));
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
    const checked={read:capture.total,total:capture.total,peers:capture.evidence.peers?.length};
    status(task,'VERIFY',checked);
    const current=await reportProgress({stage:'VERIFY',read:capture.total,total:capture.total});
    if (current.status!=='RUNNING') throw Error('核对已停止。');
    task.control.signal.throwIfAborted();
    finishing=true;
    status(task,'UPLOAD',checked);
    let receipt;
    try {receipt=await rpc(task,'finish',{capture});}
    catch {receipt=await rpc(task,'get',{},false);}
    if (receipt.status==='CANCELLED') {status(task,'CANCELLED');return;}
    if (receipt.status!=='COMPLETED' || receipt.total!==capture.total) throw Error('未确认回传。');
    status(task,'COMPLETED',{...checked,read:receipt.read});
  } catch {
    clearInterval(interval);
    await pending;
    if (task.detached) return;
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

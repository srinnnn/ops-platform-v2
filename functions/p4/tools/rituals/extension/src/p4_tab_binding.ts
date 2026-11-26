import {p4PageUrl,p4BindingReleased} from './p4_link';

// Storage is extension-scoped and survives service-worker restarts within a
// browser session. It is not a device identity or an execution authorization.
const PREFIX='p4.bound.tab.';
const OWNER_PREFIX='p4.bound.owner.';
const PENDING_PREFIX='p4.pending.task.';
async function requireNoPending(){
  const persistent=chrome.storage?.local;
  if(!persistent)throw new Error('P4 标签页恢复记录不可用');
  const entries=await persistent.get(null);
  for(const key of Object.keys(entries).filter(k=>k.startsWith(PENDING_PREFIX))){
    if(!await p4BindingReleased(key.slice(PENDING_PREFIX.length)))throw new Error('存在未协调的 P4 任务，请从原任务入口恢复');
    await persistent.remove(key);
  }
}
let queue:Promise<unknown>=Promise.resolve();
const failedTabs=new Set<number>();
function serial<T>(tabId:number,fn:()=>Promise<T>):Promise<T>{
  // Serialize across tabs too, so one task cannot be claimed by two tabs in
  // the same service worker. Persistent markers make partial writes fail closed.
  const next=queue.catch(()=>{}).then(fn);
  queue=next;
  return next;
}

export async function resolveP4Tab(tabId:number|undefined,...urls:(string|undefined)[]):Promise<string|null>{
  const page=p4PageUrl(...urls);
  const explicit=page?new URL(page).searchParams.get('p4_task'):null;
  if(tabId===undefined){if(explicit)throw new Error('P4 任务缺少标签页绑定');await requireNoPending();return null;}
  const storage=chrome.storage?.session,persistent=chrome.storage?.local;
  if(!storage||!persistent)throw new Error('P4 标签页绑定不可用');
  return serial(tabId,async()=>{
    const key=PREFIX+tabId;
    const saved=(await storage.get(key))[key];
    const marker=(await persistent.get(key))[key];
    if(saved!==undefined&&(typeof saved!=='string'||!saved))throw new Error('P4 标签页绑定无效');
    if(marker!==undefined&&(typeof marker!=='string'||!marker))throw new Error('P4 标签页恢复记录无效');
    if(failedTabs.has(tabId))throw new Error('P4 标签页绑定未确认');
    if(saved&&!marker)throw new Error('P4 标签页恢复记录缺失');
    if(saved&&marker&&saved!==marker)throw new Error('P4 标签页绑定不一致');
    if(explicit&&((saved&&explicit!==saved)||(marker&&explicit!==marker)))throw new Error('P4 标签页已绑定其他任务');
    if(!saved&&marker&&!explicit)throw new Error('P4 标签页绑定丢失，须从原任务重新打开');
    const task=explicit||saved||null;
    if(!task){await requireNoPending();return null;}
    if(!/^[A-Za-z0-9_-]{1,160}$/.test(task))throw new Error('P4 任务标识无效');
    await persistent.set({[PENDING_PREFIX+task]:true});
    const ownerKey=OWNER_PREFIX+task;
    const sessionOwner=(await storage.get(ownerKey))[ownerKey];
    const persistentOwner=(await persistent.get(ownerKey))[ownerKey];
    if((sessionOwner!==undefined&&sessionOwner!==tabId)||(persistentOwner!==undefined&&persistentOwner!==tabId))
      throw new Error('P4 任务已绑定其他标签页');
    if(saved&&(!marker||sessionOwner!==tabId||persistentOwner!==tabId))throw new Error('P4 任务绑定不完整');
    if(explicit&&!saved){
      await persistent.set({[key]:task,[ownerKey]:tabId});
      await storage.set({[key]:task,[ownerKey]:tabId});
    }
    return task;
  }).catch(error=>{
    // Once an explicit platform task was seen, an unsuccessful bind cannot
    // later be silently reinterpreted as an independent workflow.
    if(explicit)failedTabs.add(tabId);
    throw error;
  });
}

export function markP4TabFailure(tabId:number){failedTabs.add(tabId);}

export function forgetP4Tab(tabId:number):Promise<void>{
  const storage=chrome.storage?.session,persistent=chrome.storage?.local;
  if(!storage||!persistent)return Promise.reject(new Error('P4 标签页绑定不可用'));
  return serial(tabId,async()=>{
    const key=PREFIX+tabId;
    const saved=(await storage.get(key))[key],marker=(await persistent.get(key))[key];
    if(saved&&marker&&saved!==marker)throw new Error('P4 标签页绑定不一致');
    const task=saved||marker;
    if(task){
      const ownerKey=OWNER_PREFIX+task;
      const sessionOwner=(await storage.get(ownerKey))[ownerKey];
      const persistentOwner=(await persistent.get(ownerKey))[ownerKey];
      if((sessionOwner!==undefined&&sessionOwner!==tabId)||(persistentOwner!==undefined&&persistentOwner!==tabId))
        throw new Error('P4 任务已绑定其他标签页');
      await storage.remove(ownerKey);await persistent.remove(ownerKey);
    }
    await storage.remove(key);await persistent.remove(key);
    failedTabs.delete(tabId);
  });
}

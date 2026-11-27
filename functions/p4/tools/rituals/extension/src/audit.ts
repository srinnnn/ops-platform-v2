import {native,getAuditContext} from './protocol';

type Entry={event_id:string;event_type:string;audit_context:Record<string,unknown>;[key:string]:unknown};
type State={pending:number;failed:number;message:string};
const listeners=new Set<(state:State)=>void>();
const inflight=new Set<Promise<unknown>>(),failed=new Map<string,Entry>();
let lastMessage='';
let externalFailure=false;
let recovering=false;
function state():State{return {pending:inflight.size+(recovering?1:0),failed:failed.size+(externalFailure?1:0),message:lastMessage};}
function publish(){for(const listener of listeners)listener(state());}
export function watchAudit(listener:(state:State)=>void){listeners.add(listener);listener(state());return ()=>{listeners.delete(listener);};}

function send(entry:Entry):Promise<void>{
  const task=(async()=>{
    try{
      const receipt=await native<{persisted:boolean}>('queue_event',entry);
      if(receipt?.persisted!==true)throw new Error('审计未返回落盘回执');
      failed.delete(entry.event_id);
    }catch(error){failed.set(entry.event_id,entry);lastMessage=error instanceof Error?error.message:'审计写入失败';throw error;}
  })();
  inflight.add(task);publish();
  void task.finally(()=>{inflight.delete(task);publish();}).catch(()=>{});
  return task;
}
export function auditEvent(event_type:string,data:Record<string,unknown>={},context:Record<string,unknown>={}){
  return send({event_id:crypto.randomUUID(),event_type,...data,
    audit_context:{...getAuditContext(),client_at:Date.now(),...context}});
}
// Input changes are dispatched immediately. Errors remain visible until a successful retry.
export function auditChange(action:string,before:unknown,after:unknown,context:Record<string,unknown>={}){
  if(JSON.stringify(before)===JSON.stringify(after))return;
  void auditEvent('ui.changed',{action,phase:'changed',before,after},context).catch(()=>{});
}
export async function flushAudit(){
  while(inflight.size)await Promise.allSettled([...inflight]);
  if(recovering)throw new Error('正在恢复审计记录，请稍后重试');
  if(failed.size||externalFailure)throw new Error('审计异常：有操作尚未保存，请重试审计写入');
}
export async function retryAudit(){
  recovering=true;publish();
  try{
    await auditEvent('audit.retry_requested',{phase:'requested',pending_event_ids:[...failed.keys()]}).catch(()=>{});
    await Promise.allSettled([...failed.values()].map(send));
    const reply=await chrome.runtime.sendMessage({type:'RITUALS_AUDIT_RETRY'});
    if(!reply?.ok)throw new Error(reply?.error||'审计重试失败');
    await Promise.allSettled([...failed.values()].map(send));
    await auditEvent('audit.retry_succeeded',{phase:'succeeded'});
    externalFailure=false;recovering=false;publish();await flushAudit();
  }catch(error){externalFailure=true;lastMessage=error instanceof Error?error.message:'审计重试失败';throw error;}
  finally{recovering=false;publish();}
}
export async function audited<T>(action:string,task:()=>Promise<T>,data:Record<string,unknown>={},context:Record<string,unknown>={}):Promise<T>{
  const interaction_id=crypto.randomUUID();
  await flushAudit();
  await auditEvent('ui.requested',{action,phase:'requested',interaction_id,...data},context);
  try{
    const result=await task();
    await auditEvent('ui.succeeded',{action,phase:'succeeded',interaction_id},context);
    return result;
  }catch(error){
    await auditEvent('ui.failed',{action,phase:'failed',interaction_id,error:error instanceof Error?error.message:'操作失败'},context);
    throw error;
  }
}

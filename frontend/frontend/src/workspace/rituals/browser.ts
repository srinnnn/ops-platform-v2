import {ApiError,coreRequest} from '../../api/core';
import {chromeDevices,type ReviewComputer} from '../../api/anfReviewStart';
import {canStart,phase,ritualsApp,scoped,type Scope,type Task} from './task';

const approvals='/automation/my-review-starts';
const timeout=(signal:AbortSignal)=>AbortSignal.any([signal,AbortSignal.timeout(10000)]);
type Device=Pick<ReviewComputer,'binding_id'|'resource_generation'>;
export type BrowserChoice=Device & {device_name:string;standard:string;confirmation:string};
const invalid=()=>new Error('本次核价的浏览器或标准发生变化，请核对原任务。');
const scopeOf=(s:Scope)=>({brand_id:s.brandId,application_id:ritualsApp});
const query=(s:Scope)=>({...scopeOf(s),client:'chrome'});

export async function findBrowser(s:Scope,row:Task,signal:AbortSignal):Promise<BrowserChoice|null>{
  if(!scoped(row,s)||!canStart(row))throw invalid();
  const items=await chromeDevices(s.employee,timeout(signal),query(s));
  if(!items.length)return null;
  if(items.length!==1)throw Error('多个浏览器正在接收核价任务。请只保留本次使用的浏览器连接，再重新核对。');
  const {binding_id,resource_generation,device_name}=items[0];
  return {binding_id,resource_generation,device_name,standard:row.standard_sha256,confirmation:row.pdf_confirmation_sha256!};
}
export function pinned(device:BrowserChoice,row:Task){
  if(!device||!/^[a-f0-9]{32}$/.test(device.binding_id)||!Number.isSafeInteger(device.resource_generation)||
    device.resource_generation<1||row.standard_sha256!==device.standard||row.pdf_confirmation_sha256!==device.confirmation)
    throw invalid();
  return device;
}
export async function checkBrowser(s:Scope,row:Task,choice:BrowserChoice,signal:AbortSignal){
  const current=await findBrowser(s,row,signal);
  pinned(choice,row);
  if(!current||current.binding_id!==choice.binding_id||current.resource_generation!==choice.resource_generation)throw invalid();
}

type Start={task_id:string;execution_id:string;start_status:string;chrome_rituals_price?:boolean};
export async function startStatus(row:Task,signal:AbortSignal){
  if(!row.execution_id||phase(row)!=='QUEUED')throw invalid();
  const status=await coreRequest<Start>(approvals+'/'+encodeURIComponent(row.execution_id),{signal:timeout(signal)});
  if(status?.task_id!==row.task_id||status.execution_id!==row.execution_id||
     !['MANUAL','AUTHORIZED','AUTO','STORE_BUSY'].includes(status.start_status))throw invalid();
  return status;
}

// The intent is saved before dispatch. A timeout never triggers another dispatch or
// silently changes the selected device. Core owns the authoritative approval.
export async function attachBrowser(s:Scope,row:Task,choice:BrowserChoice,signal:AbortSignal){
  if(!scoped(row,s)||!row.execution_id||phase(row)!=='QUEUED'||row.result)throw invalid();
  const {binding_id,resource_generation}=pinned(choice,row);
  const key=approvals+'/'+encodeURIComponent(row.execution_id);
  const params=new URLSearchParams({binding_id,resource_generation:String(resource_generation)});
  const body={...scopeOf(s),binding_id,resource_generation,task_id:row.task_id,execution_id:row.execution_id,chrome_rituals_price:true};
  const matches=(data:Record<string,unknown>)=>data&&Object.entries(body).every(([k,v])=>data[k]===v);
  async function read(){
    try{
      const receipt=await coreRequest<Record<string,unknown>>(key+'?'+params,{signal:timeout(signal)});
      if(!matches(receipt))throw invalid();
      return true;
    }catch(error){
      if(error instanceof ApiError&&error.status===404&&error.code==='RESOURCE_NOT_FOUND')return false;
      throw error;
    }
  }
  if(await read())return;
  const status=await startStatus(row,signal);
  if(status.start_status!=='MANUAL'||status.chrome_rituals_price!==true)throw invalid();
  const items=await chromeDevices(s.employee,timeout(signal),query(s));
  if(!items.some(d=>d.binding_id===binding_id&&d.resource_generation===resource_generation))throw invalid();
  signal.throwIfAborted();
  try{
    const reply=await coreRequest<Record<string,unknown>>(approvals,{method:'POST',body,signal:timeout(signal)});
    if(matches(reply))return;
  }catch{signal.throwIfAborted();}
  if(!await read())throw Error('浏览器接单结果待确认，正在核对原任务，请勿重复提交。');
}

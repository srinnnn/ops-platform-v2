import {ApiError,coreRequest} from './core';
import {validDeviceName} from './deviceBindings';
import {assertAnfScope,type AnfScope,type AnfTask} from './anfReview';

export type ReviewComputer = {
  employee_id:string; binding_id:string; resource_generation:number;
  revoked:boolean; redeemed:boolean; resource_id:string; device_name:string; expires_at:string;
};
const identifier=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{32}$/.test(value);
const invalid=()=>new ApiError(200,'INVALID_RESPONSE');
export async function reviewComputers(scope:AnfScope,signal:AbortSignal){
  assertAnfScope(scope);
  return boundReviewComputers(scope.employee_id,signal);
}

export async function boundReviewComputers(employee:string,signal:AbortSignal,scope?:{brand_id:string;application_id:string}){
  const result=await coreRequest<{items:ReviewComputer[]}>('/me/device-bindings'+(scope?'?'+new URLSearchParams(scope):''),{signal});
  if(!Array.isArray(result?.items))throw invalid();
  const seen=new Set<string>();
  for(const item of result.items){
    if(!item||item.revoked!==false||item.redeemed!==true||item.employee_id!==employee||!identifier(item.binding_id)||seen.has(item.binding_id)||
      !identifier(item.resource_id)||!Number.isSafeInteger(item.resource_generation)||item.resource_generation<1||
      typeof item.device_name!=='string'||!validDeviceName(item.device_name)||
      typeof item.expires_at!=='string'||!Number.isFinite(Date.parse(item.expires_at)))throw invalid();
    seen.add(item.binding_id);
  }
  return result.items.filter(item=>Date.parse(item.expires_at)>Date.now());
}

export async function registerReviewStart(scope:AnfScope,computer:ReviewComputer,task:AnfTask,signal:AbortSignal){
  assertAnfScope(scope);
  if(computer.employee_id!==scope.employee_id||task.employee_id!==scope.employee_id||task.brand_id!==scope.brand_id||
    task.application_id!==scope.application_id||task.shop_id!==scope.shop_id||!task.task_id||!task.execution_id)throw invalid();
  const body={binding_id:computer.binding_id,resource_generation:computer.resource_generation,
    brand_id:scope.brand_id,application_id:scope.application_id,task_id:task.task_id,execution_id:task.execution_id};
  signal.throwIfAborted();
  const receipt=await coreRequest<Record<string,unknown>>('/automation/my-review-starts',{method:'POST',body,signal});
  if(!receipt||Object.entries(body).some(([key,value])=>receipt[key]!==value))
    throw new ApiError(200,'INVALID_RESPONSE','','UNKNOWN');
}

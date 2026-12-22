import {ApiError,coreRequest} from './core';
import {validDeviceName} from './deviceBindings';
import {assertAnfScope,type AnfScope,type AnfTask} from './anfReview';

export type ReviewComputer = {
  client?:'chrome'; ready_brand_ids?:string[]; scheduled_reviews?:true;
  pilot_auto?:true; bape_ready?:boolean; employee_id:string; binding_id:string; resource_generation:number;
  revoked:boolean; redeemed:boolean; resource_id:string; device_name:string; expires_at:string;
};
const identifier=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{32}$/.test(value);
const invalid=()=>new ApiError(200,'INVALID_RESPONSE');
export async function reviewComputers(scope:AnfScope,signal:AbortSignal){
  assertAnfScope(scope);
  return onlineReviewComputers(scope.employee_id,signal);
}

export async function onlineReviewComputers(employee:string,signal:AbortSignal){
  return (await listDevices(employee,signal,'')).filter(item=>item.client===undefined);
}

const bapeBrand='b3fcfcc319ba669fae2a92780cc62601';
const bapeApp='p4-bape-price-verification';
export const couponBrowserScope={brand_id:'842552234f8c9496f6c55ba2359ae221',application_id:'p4-rapido-review',client:'chrome'} as const;
type ChromeScope={brand_id:string;application_id:string;client:string};

export async function chromeDevices(employee:string,signal:AbortSignal,scope?:ChromeScope){
  if(scope&&(scope.client!=='chrome'||!(scope.brand_id===bapeBrand&&scope.application_id===bapeApp||
    scope.brand_id===couponBrowserScope.brand_id&&scope.application_id===couponBrowserScope.application_id)))throw invalid();
  const query=scope?new URLSearchParams({brand_id:scope.brand_id,application_id:scope.application_id,client:'chrome'}).toString():'client=chrome';
  const devices=await listDevices(employee,signal,'?'+query);
  return devices.filter(item=>item.client==='chrome'&&(!scope||
    item.ready_brand_ids?.length===1&&item.ready_brand_ids[0]===scope.brand_id));
}

async function listDevices(employee:string,signal:AbortSignal,query:string){
  if(!employee)throw invalid();
  const result=await coreRequest<{items:ReviewComputer[]}>('/me/device-bindings'+query,{signal});
  if(!Array.isArray(result?.items))throw invalid();
  const seen=new Set<string>();
  for(const item of result.items){
    if(!item||item.revoked!==false||item.redeemed!==true||item.employee_id!==employee||!identifier(item.binding_id)||seen.has(item.binding_id)||
      !identifier(item.resource_id)||!Number.isSafeInteger(item.resource_generation)||item.resource_generation<1||
      item.ready_brand_ids!==undefined&&(!Array.isArray(item.ready_brand_ids)||!item.ready_brand_ids.every(identifier))||
      item.scheduled_reviews!==undefined&&(item.client!=='chrome'||item.scheduled_reviews!==true)||
      typeof item.device_name!=='string'||!validDeviceName(item.device_name)||
      typeof item.expires_at!=='string'||!Number.isFinite(Date.parse(item.expires_at)))throw invalid();
    seen.add(item.binding_id);
  }
  return result.items.filter(item=>Date.parse(item.expires_at)>Date.now());
}

export async function registerReviewStart(scope:AnfScope,computer:ReviewComputer,task:AnfTask,signal:AbortSignal){
  assertAnfScope(scope);
  return registerConfirmedComputer(scope,computer,task,signal);
}

type StartScope={employee_id:string;brand_id:string;application_id:string;shop_id:string};
export async function registerBapeStart(scope:StartScope,computer:ReviewComputer,task:StartScope & {task_id:string;execution_id?:string},signal:AbortSignal){
  if(scope.brand_id!==bapeBrand||scope.application_id!==bapeApp||!scope.shop_id||computer.bape_ready!==true||
    !(Date.parse(computer.expires_at)>Date.now()))throw invalid();
  return registerConfirmedComputer(scope,computer,task,signal);
}

export async function registerConfirmedComputer(scope:StartScope,computer:ReviewComputer,task:StartScope & {task_id:string;execution_id?:string},signal:AbortSignal){
  if(computer.client!==undefined||computer.employee_id!==scope.employee_id||task.employee_id!==scope.employee_id||task.brand_id!==scope.brand_id||
    task.application_id!==scope.application_id||task.shop_id!==scope.shop_id||!task.task_id||!task.execution_id)throw invalid();
  const body={binding_id:computer.binding_id,resource_generation:computer.resource_generation,
    brand_id:scope.brand_id,application_id:scope.application_id,task_id:task.task_id,execution_id:task.execution_id};
  signal.throwIfAborted();
  const receipt=await coreRequest<Record<string,unknown>>('/automation/my-review-starts',{method:'POST',body,signal});
  if(!receipt||Object.entries(body).some(([key,value])=>receipt[key]!==value))
    throw new ApiError(200,'INVALID_RESPONSE','','UNKNOWN');
}

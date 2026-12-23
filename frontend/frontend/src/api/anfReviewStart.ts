import {ApiError,coreRequest} from './core';
import {listDevices,type RegisteredDevice} from './registeredDevices';
import {assertAnfScope,type AnfScope,type AnfTask} from './anfReview';

export type ReviewComputer = RegisteredDevice & {bape_ready?:boolean};
const invalid=()=>new ApiError(200,'INVALID_RESPONSE');
export async function reviewComputers(scope:AnfScope,signal:AbortSignal){
  assertAnfScope(scope);
  return onlineReviewComputers(scope.employee_id,signal);
}

export async function onlineReviewComputers(employee:string,signal:AbortSignal):Promise<ReviewComputer[]>{
  return (await listDevices(employee,signal)).filter(item=>item.client===undefined);
}

const bapeBrand='b3fcfcc319ba669fae2a92780cc62601';
const bapeApp='p4-bape-price-verification';
export const couponBrowserScope={brand_id:'842552234f8c9496f6c55ba2359ae221',application_id:'p4-rapido-review',client:'chrome'} as const;
type ChromeScope={brand_id:string;application_id:string;client:string};

export async function chromeDevices(employee:string,signal:AbortSignal,scope?:ChromeScope):Promise<ReviewComputer[]>{
  if(scope&&(scope.client!=='chrome'||!(scope.brand_id===bapeBrand&&scope.application_id===bapeApp||
    scope.brand_id===couponBrowserScope.brand_id&&scope.application_id===couponBrowserScope.application_id)))throw invalid();
  const devices=await listDevices(employee,signal,scope?{...scope,client:'chrome'}:'chrome');
  return devices.filter(item=>item.client==='chrome'&&(!scope||
    item.ready_brand_ids?.length===1&&item.ready_brand_ids[0]===scope.brand_id));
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

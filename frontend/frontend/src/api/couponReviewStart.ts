import {chromeDevices,couponBrowserScope,type ReviewComputer} from './anfReviewStart';
import {ApiError,coreRequest} from './core';
import {referenceId} from './p4';

const {brand_id,application_id}=couponBrowserScope;
const starts='/automation/my-review-starts';
type Scope={brand_id:string;application_id:string;shop_id:string;employee_id:string};
type CouponTask=Scope&{task_id:string;execution_id?:string;operation?:string;scheduled_for?:string;schedule_id?:string};
export const isBrowserCoupon=(scope:Scope,operation?:string)=>operation==='coupon'&&scope.shop_id==='sit-rapido-review'&&
  scope.brand_id===brand_id&&scope.application_id===application_id;
export const browserKey=(computer:ReviewComputer)=>[computer.binding_id,computer.resource_id,computer.resource_generation].join(':');
const timeout=(signal:AbortSignal)=>AbortSignal.any([signal,AbortSignal.timeout(10000)]);
export async function verifyCouponBrowser(employee:string,key:string,signal:AbortSignal){
  const rows=await chromeDevices(employee,timeout(signal),couponBrowserScope);
  if(!rows.some(row=>browserKey(row)===key))
    throw Error('原浏览器已离线、已换人或授权已变化。请核对原浏览器的登记与商家网站授权。');
}
function path(task:CouponTask){
  if(!isBrowserCoupon(task,task.operation)||!task.employee_id||task.schedule_id||task.scheduled_for||
      !/^[a-f0-9]{32}$/.test(task.task_id)||!referenceId(task.execution_id))
    throw Error('无法核对本次优惠券任务的执行范围。');
  return starts+'/'+encodeURIComponent(task.execution_id);
}
export async function couponStartStatus(task:CouponTask,signal:AbortSignal){
  const status=await coreRequest<{task_id:string;execution_id:string;start_status:string;chrome_rapido_coupon?:boolean}>(
    path(task),{signal:timeout(signal)});
  if(status?.task_id!==task.task_id||status.execution_id!==task.execution_id||
      !['MANUAL','AUTO','STORE_BUSY','AUTHORIZED','EXPIRED','UNAVAILABLE'].includes(status.start_status))
    throw Error('尚未核实原任务的执行方式，请勿重复提交。');
  return status;
}
function approval(task:CouponTask,key:string){
  const [binding_id,,generation]=key.split(':');
  if(!/^[a-f0-9]{32}:[a-f0-9]{32}:[1-9]\d*$/.test(key)||!Number.isSafeInteger(Number(generation)))
    throw Error('无法确认本单原浏览器，请核对原任务。');
  return {binding_id,resource_generation:Number(generation),brand_id,application_id,task_id:task.task_id,
    execution_id:task.execution_id,chrome_rapido_coupon:true};
}
export async function readCouponApproval(task:CouponTask,key:string,signal:AbortSignal){
  const body=approval(task,key);
  const query=new URLSearchParams({binding_id:body.binding_id,resource_generation:String(body.resource_generation)});
  try{
    const reply=await coreRequest<Record<string,unknown>>(path(task)+'?'+query,{signal:timeout(signal)});
    if(!reply||Object.keys(reply).length!==Object.keys(body).length||
        Object.entries(body).some(([field,value])=>reply[field]!==value))throw Error();
    return true;
  }catch(error){
    if(error instanceof ApiError&&error.status===404&&error.code==='RESOURCE_NOT_FOUND')return false;
    throw Error('原任务的浏览器授权待核实，请保留原任务，勿重复提交。');
  }
}
export async function approveCouponBrowser(task:CouponTask,key:string,signal:AbortSignal,beforeWrite:()=>void){
  const status=await couponStartStatus(task,signal);
  if(status.start_status!=='MANUAL'||status.chrome_rapido_coupon!==true)
    throw Error('当前任务不能再授权给浏览器，请在原任务核对进度。');
  await verifyCouponBrowser(task.employee_id,key,signal);
  const body=approval(task,key);
  signal.throwIfAborted();
  beforeWrite();
  try{
    await coreRequest(starts,{method:'POST',body,signal:timeout(signal)});
  }catch{signal.throwIfAborted();}
  // The original assignment is authoritative even if the POST response was lost.
  if(!await readCouponApproval(task,key,signal))
    throw Error('任务已创建，尚未读到浏览器授权。请点击“核对并继续原任务”。');
}

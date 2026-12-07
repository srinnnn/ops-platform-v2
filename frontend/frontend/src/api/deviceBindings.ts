import {ApiError,coreRequest} from './core';
import {confirmOperation,getOperation,operationReceiptsChanged} from './operations';

export type DeviceApprovalIntent={actor:string;challenge:string;deviceName:string;operationId:string;idempotencyKey:string;attempted:boolean};
export type DeviceBinding={binding_id:string;employee_id:string;device_name:string;resource_id:string;resource_generation:number;approved_at:string;redeem_by:string;expires_at:string;revision:number;revoked:boolean;redeemed:boolean};
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const id=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const bindingID=/^[a-f0-9]{32}$/;
const storageError=()=>new Error('原设备连接请求无法核实，请保留当前页面并核对原结果。');

export function validDeviceChallenge(value:string){
  if(!/^[A-Za-z0-9_-]{43}$/.test(value))return false;
  try{const raw=atob(value.replaceAll('-','+').replaceAll('_','/')+'=');return raw.length===32&&btoa(raw).replaceAll('+','-').replaceAll('/','_').replaceAll('=','')===value;}catch{return false;}
}
export function validDeviceName(value:string){return value===value.trim()&&Array.from(value).length>=1&&Array.from(value).length<=80&&!/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value);}
function key(actor:string,challenge:string){if(!id.test(actor)||!validDeviceChallenge(challenge))throw storageError();return 'ops-device-approval:'+actor+':'+challenge;}
function validIntent(v:unknown,actor:string,challenge:string):v is DeviceApprovalIntent{
  const r=v as DeviceApprovalIntent|null;return Boolean(r&&r.actor===actor&&r.challenge===challenge&&validDeviceName(r.deviceName)&&uuid.test(r.operationId)&&uuid.test(r.idempotencyKey)&&typeof r.attempted==='boolean'&&Object.keys(r).length===6);
}
export function readDeviceApprovalIntent(actor:string,challenge:string):DeviceApprovalIntent|null{
  try{const raw=localStorage.getItem(key(actor,challenge));if(raw===null)return null;const v:unknown=JSON.parse(raw);if(!validIntent(v,actor,challenge))throw storageError();return v;}catch{throw storageError();}
}
function save(intent:DeviceApprovalIntent){const value=JSON.stringify(intent);try{if(!validIntent(intent,intent.actor,intent.challenge))throw storageError();const k=key(intent.actor,intent.challenge);localStorage.setItem(k,value);if(localStorage.getItem(k)!==value)throw storageError();}catch{throw storageError();}}
export function startDeviceApprovalIntent(actor:string,challenge:string,deviceName:string){
  if(readDeviceApprovalIntent(actor,challenge)||!validDeviceName(deviceName))throw storageError();const intent={actor,challenge,deviceName,operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID(),attempted:false};save(intent);return intent;
}
export async function readDeviceBinding(actor:string,binding:string,signal:AbortSignal){
  if(!id.test(actor)||!bindingID.test(binding))throw new ApiError(200,'INVALID_RESPONSE');
  const v=await coreRequest<DeviceBinding>('/me/device-bindings/'+binding,{signal});
  if(!v||v.binding_id!==binding||v.employee_id!==actor||!validDeviceName(v.device_name)||!bindingID.test(v.resource_id)||
    !Number.isSafeInteger(v.resource_generation)||v.resource_generation<1||!Number.isSafeInteger(v.revision)||v.revision<1||
    ![v.approved_at,v.redeem_by,v.expires_at].every(x=>typeof x==='string'&&Number.isFinite(Date.parse(x)))||
    Date.parse(v.redeem_by)<Date.parse(v.approved_at)||Date.parse(v.redeem_by)>Date.parse(v.expires_at)||
    typeof v.revoked!=='boolean'||typeof v.redeemed!=='boolean')throw new ApiError(200,'INVALID_RESPONSE');
  return v;
}
export async function approveDevice(intent:DeviceApprovalIntent,signal:AbortSignal):Promise<DeviceBinding>{
  const stored=readDeviceApprovalIntent(intent.actor,intent.challenge);if(!stored||JSON.stringify(stored)!==JSON.stringify(intent))throw storageError();
  const first=!stored.attempted;stored.attempted=true;save(stored);intent.attempted=true;
  let receipt;
  try{receipt=await getOperation(intent.actor,intent.operationId,signal);}catch(error){
    if(!(error instanceof ApiError)||error.status!==404)throw error;
    if(!first)throw new ApiError(0,'DEVICE_BINDING_RESULT_UNKNOWN','','UNKNOWN');
  }
  if(!receipt){
    try{await coreRequest('/me/device-bindings/approvals',{method:'POST',body:{code_challenge:intent.challenge,device_name:intent.deviceName},operationId:intent.operationId,idempotencyKey:intent.idempotencyKey,signal});}
    catch(error){signal.throwIfAborted();if(!(error instanceof ApiError))throw error;}
    receipt=await getOperation(intent.actor,intent.operationId,signal);
  }
  if(receipt.operation_id!==intent.operationId||receipt.operation_type!=='employee-device.approve')throw new ApiError(200,'INVALID_RESPONSE');
  if(receipt.state==='NOT_APPLIED'){
    if(receipt.acknowledgement_state!=='ACKNOWLEDGED')await confirmOperation(intent.actor,intent.operationId,'OUTCOME_ACKNOWLEDGED',signal);
    window.dispatchEvent(new Event(operationReceiptsChanged));throw new Error('设备连接未确认，请在“我的操作”中查看这次请求。');
  }
  if(receipt.state!=='COMMITTED')throw new ApiError(0,'DEVICE_BINDING_RESULT_UNKNOWN','','UNKNOWN');
  const ref=receipt.result_ref;if(ref?.type!=='employee-device-binding'||ref.employee_id!==intent.actor||!bindingID.test(ref.id)||!Number.isSafeInteger(ref.revision)||!ref.revision||ref.revision<1)throw new ApiError(200,'INVALID_RESPONSE');
  const binding=await readDeviceBinding(intent.actor,ref.id,signal);
  if(binding.device_name!==intent.deviceName||binding.revision<ref.revision)throw new ApiError(200,'INVALID_RESPONSE');
  if(receipt.acknowledgement_state!=='ACKNOWLEDGED')await confirmOperation(intent.actor,intent.operationId,'OBJECT_VERIFIED',signal);
  window.dispatchEvent(new Event(operationReceiptsChanged));return binding;
}

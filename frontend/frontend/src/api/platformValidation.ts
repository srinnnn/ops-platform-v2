import {ApiError,coreRequest} from './core';
import {confirmOperation,getOperation,operationReceiptsChanged,type OperationReceipt} from './operations';
import {validExecutionName} from './executionNames';
import type {TaskNotification} from './taskNotifications';

export const PLATFORM_VALIDATION_APP='platform-validation';
export const PLATFORM_VALIDATION_SOURCE='ops-platform-validation';
export type ValidationCreateBody={task_id:string;display_name:string;run_at?:string;require_confirmation:boolean;notification?:{recipient_id:string;remind_at?:string}};
export type ValidationCreateRequest={operationId:string;idempotencyKey:string;body:ValidationCreateBody};
export type ValidationConfirmRequest={operationId:string;idempotencyKey:string;body:{expected_revision:number}};
export type ValidationTask={execution_id:string;task_id:string;employee_id:string;brand_id:string;application_id:typeof PLATFORM_VALIDATION_APP;
  source_application:typeof PLATFORM_VALIDATION_SOURCE;dispatch_state:string;revision:number;synthetic_acceptance:true;
  result_ref:string|null;closure_state:string;event_revision:number;lease_id:string|null;fencing_token:number;lease_expires_at:string|null;
  result?:{algorithm:'sha256';input:string;sha256:string};notification?:TaskNotification|null};
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const validID=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v);
const positive=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
const states=new Set(['SCHEDULED','QUEUED','CLAIMED','RUNNING','UPLOAD_PENDING','VALIDATING','WAITING_FOR_USER','AUTH_EXPIRED','EXECUTION_COMPLETED','FAILED','CANCELLED','CANCEL_REQUESTED','CLEANUP_PENDING','EXPIRED','OUTCOME_UNKNOWN']);
const mismatch=()=>new ApiError(200,'INVALID_RESPONSE');
const unknown=()=>new ApiError(202,'HTTP_202','','UNKNOWN');
const nullableID=(v:unknown)=>v===null||validID(v);

export async function acknowledgeValidationNotApplied(actor:string,operationId:string,type:'platform-validation.task.create'|'platform-validation.task.confirm',signal:AbortSignal):Promise<OperationReceipt|null>{
  let receipt:OperationReceipt;
  try{receipt=await getOperation(actor,operationId,signal);}catch{signal.throwIfAborted();return null;}
  if(receipt.operation_id!==operationId||receipt.operation_type!==type||receipt.state!=='NOT_APPLIED')return null;
  if(receipt.acknowledgement_state!=='ACKNOWLEDGED'){
    if(receipt.available_acknowledgement_mode!=='OUTCOME_ACKNOWLEDGED')return null;
    receipt=await confirmOperation(actor,operationId,'OUTCOME_ACKNOWLEDGED',signal);
  }
  if(receipt.operation_id!==operationId||receipt.operation_type!==type||receipt.state!=='NOT_APPLIED'||
    receipt.acknowledgement_state!=='ACKNOWLEDGED'||receipt.acknowledgement_mode!=='OUTCOME_ACKNOWLEDGED'||receipt.acknowledged_by!==actor)return null;
  return receipt;
}

export async function readValidationTask(actor:string,expectedBrand:string,executionId:string,signal:AbortSignal):Promise<ValidationTask>{
  if(!validID(actor)||!validID(expectedBrand)||!validID(executionId))throw mismatch();
  const value=await coreRequest<ValidationTask>(`/me/platform-validation/tasks/${encodeURIComponent(executionId)}`,{signal});
  if(!value||value.execution_id!==executionId||!validID(value.task_id)||value.employee_id!==actor||value.brand_id!==expectedBrand||
    value.application_id!==PLATFORM_VALIDATION_APP||value.source_application!==PLATFORM_VALIDATION_SOURCE||value.synthetic_acceptance!==true||
    !positive(value.revision)||!states.has(value.dispatch_state)||typeof value.closure_state!=='string'||
    !Number.isSafeInteger(value.event_revision)||value.event_revision<0||!Number.isSafeInteger(value.fencing_token)||value.fencing_token<0||
    !nullableID(value.lease_id)||value.result_ref!==null&&typeof value.result_ref!=='string'||
    value.lease_expires_at!==null&&(typeof value.lease_expires_at!=='string'||!Number.isFinite(Date.parse(value.lease_expires_at))))throw mismatch();
  if(value.dispatch_state==='EXECUTION_COMPLETED'&&(!value.result||value.result.algorithm!=='sha256'||value.result.input!==value.task_id||!/^[a-f0-9]{64}$/.test(value.result.sha256)))throw mismatch();
  const n=value.notification;
  if(n!==undefined&&n!==null&&(!/^[a-f0-9]{32}$/.test(n.notification_id)||n.execution_id!==executionId||!uuid.test(n.recipient_id)||
    n.trigger!=='REMINDER'||n.event_revision!==0||!positive(n.revision)||typeof n.enabled!=='boolean'||typeof n.immediate!=='boolean'||
    !Number.isFinite(Date.parse(n.remind_at))||!['PENDING','CLAIMED','ACCEPTED','REJECTED','UNKNOWN','CANCELLED','SUPPRESSED'].includes(n.status)||
    n.message_id!==undefined&&typeof n.message_id!=='string'))throw mismatch();
  return value;
}

function identity(request:ValidationCreateRequest|ValidationConfirmRequest){
  if(!request||!uuid.test(request.operationId)||!uuid.test(request.idempotencyKey)||!request.body)throw new ApiError(422,'VALIDATION_ERROR');
}
export function isValidationCreateRequest(value:unknown):value is ValidationCreateRequest{
  const r=value as ValidationCreateRequest|null,b=r?.body;
  return Boolean(r&&uuid.test(r.operationId)&&uuid.test(r.idempotencyKey)&&b&&validID(b.task_id)&&validExecutionName(b.display_name)&&
    typeof b.require_confirmation==='boolean'&&(b.run_at===undefined||typeof b.run_at==='string'&&Number.isFinite(Date.parse(b.run_at)))&&
    (b.notification===undefined||b.notification&&uuid.test(b.notification.recipient_id)&&
      (b.notification.remind_at===undefined||typeof b.notification.remind_at==='string'&&Number.isFinite(Date.parse(b.notification.remind_at)))&&
      Object.keys(b.notification).every(k=>['recipient_id','remind_at'].includes(k)))&&
    Object.keys(b).every(k=>['task_id','display_name','run_at','require_confirmation','notification'].includes(k)));
}

// Only the initial receipt read can prove cancellation happened before any write.
export class ValidationLookupInterrupted extends Error {
  constructor(){super('提交前的回执查询已中断，请继续核对原任务。');}
}

async function submit(actor:string,brand:string,request:ValidationCreateRequest|ValidationConfirmRequest,allowInitialWrite:boolean,signal:AbortSignal,executionId?:string){
  identity(request);if(!validID(actor)||!validID(brand)||executionId!==undefined&&!validID(executionId))throw mismatch();
  const confirming=executionId!==undefined,type=confirming?'platform-validation.task.confirm':'platform-validation.task.create';
  if(confirming){
    const b=request.body as ValidationConfirmRequest['body'];
    if(!positive(b.expected_revision)||Object.keys(b).length!==1)throw new ApiError(422,'VALIDATION_ERROR');
  }else if(!isValidationCreateRequest(request))throw new ApiError(422,'VALIDATION_ERROR');
  let receipt:OperationReceipt|undefined;
  try{receipt=await getOperation(actor,request.operationId,signal);}catch(error){
    if(allowInitialWrite && signal.aborted)throw new ValidationLookupInterrupted();
    if(!(error instanceof ApiError)||error.status!==404)throw error;
    if(!allowInitialWrite)throw unknown();
  }
  if(!receipt){
    if(!allowInitialWrite)throw unknown();
    if(signal.aborted)throw new ValidationLookupInterrupted();
    try{await coreRequest(`/me/platform-validation/tasks${confirming?'/'+encodeURIComponent(executionId!)+'/confirmation':''}`,{
      method:'POST',body:request.body,operationId:request.operationId,idempotencyKey:request.idempotencyKey,signal});
    }catch(error){
      // Both accepted execution and an uncertain transport are resolved only by reading the original receipt.
      if(!(error instanceof ApiError)||error.outcome!=='UNKNOWN')throw error;
    }
    try{receipt=await getOperation(actor,request.operationId,signal);}catch(error){
      if(error instanceof ApiError&&error.status===404)throw unknown();throw error;
    }
  }
  if(receipt.operation_id!==request.operationId||receipt.operation_type!==type)throw mismatch();
  if(receipt.state==='NOT_APPLIED')throw new ApiError(409,'OPERATION_NOT_APPLIED');
  if(receipt.state!=='COMMITTED')throw unknown();
  const ref=receipt.result_ref;
  if(receipt.operation_type!==type||ref?.type!=='platform-validation-task'||ref.employee_id!==actor||ref.brand_id!==brand||
    ref.application_id!==PLATFORM_VALIDATION_APP||ref.module_id!=='P1'||!positive(ref.revision)||!validID(ref.id)||
    confirming&&ref.id!==executionId)throw mismatch();
  const task=await readValidationTask(actor,brand,ref.id,signal);
  if(task.revision<ref.revision||(!confirming&&task.task_id!==(request as ValidationCreateRequest).body.task_id)||
    confirming&&ref.revision<(request as ValidationConfirmRequest).body.expected_revision)throw mismatch();
  if(!confirming&&(request as ValidationCreateRequest).body.notification){
    const intended=(request as ValidationCreateRequest).body.notification!,actual=task.notification;
    if(!actual||!/^[a-f0-9]{32}$/.test(actual.notification_id)||actual.execution_id!==task.execution_id||actual.trigger!=='REMINDER'||
      actual.event_revision!==0||!positive(actual.revision)||actual.recipient_id!==intended.recipient_id||
      actual.immediate!==(intended.remind_at===undefined)||!Number.isFinite(Date.parse(actual.remind_at))||
      intended.remind_at!==undefined&&Date.parse(actual.remind_at)!==Date.parse(intended.remind_at))throw mismatch();
  }
  if(receipt.acknowledgement_state!=='ACKNOWLEDGED')await confirmOperation(actor,request.operationId,'OBJECT_VERIFIED',signal);
  window.dispatchEvent(new Event(operationReceiptsChanged));
  return task;
}

export function createValidationTask(actor:string,expectedBrand:string,request:ValidationCreateRequest,allowInitialWrite:boolean,signal:AbortSignal){
  return submit(actor,expectedBrand,request,allowInitialWrite,signal);
}
export function confirmValidationTask(actor:string,expectedBrand:string,executionId:string,request:ValidationConfirmRequest,allowInitialWrite:boolean,signal:AbortSignal){
  return submit(actor,expectedBrand,request,allowInitialWrite,signal,executionId);
}

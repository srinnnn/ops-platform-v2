import {ApiError, coreRequest} from './core';
import {confirmOperation,getOperation,operationReceiptsChanged} from './operations';
import {TaskStepNotApplied} from './taskStepFailure';

export type NotificationPreference = {enabled:true; kind:'person'|'group'; recipient_id:string; remind_at?:string};
export type NotificationRequest = {operationId:string; idempotencyKey:string; preference:NotificationPreference};
export type TaskNotification = {notification_id:string; execution_id:string; recipient_id:string;
  trigger:'REMINDER'; event_revision:number; revision:number; enabled:boolean; remind_at:string; immediate:boolean;
  status:'PENDING'|'CLAIMED'|'ACCEPTED'|'REJECTED'|'UNKNOWN'|'CANCELLED'|'SUPPRESSED'; message_id?:string};
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const executionId=/^[A-Za-z0-9_-]{1,128}$/;
export function isNotificationPreference(value:unknown):value is NotificationPreference {
  const row=value as NotificationPreference|null;
  return Boolean(row && row.enabled===true && ['person','group'].includes(row.kind) && uuid.test(row.recipient_id) &&
    (row.remind_at===undefined || typeof row.remind_at==='string' && Number.isFinite(Date.parse(row.remind_at))));
}
export function isNotificationRequest(value:unknown):value is NotificationRequest {
  const row=value as NotificationRequest|null;
  return Boolean(row && uuid.test(row.operationId) && uuid.test(row.idempotencyKey) && isNotificationPreference(row.preference));
}
export async function readTaskNotification(execution:string,signal:AbortSignal) {
  if(!executionId.test(execution))throw new ApiError(200,'INVALID_RESPONSE');
  const row=await coreRequest<TaskNotification>(`/me/executions/${encodeURIComponent(execution)}/notifications`,{signal});
  if(!row || !/^[a-f0-9]{32}$/.test(row.notification_id) || row.execution_id!==execution || !uuid.test(row.recipient_id) ||
    row.trigger!=='REMINDER' || row.event_revision!==0 || !Number.isSafeInteger(row.revision) || row.revision<1 ||
    typeof row.enabled!=='boolean' || typeof row.immediate!=='boolean' || !Number.isFinite(Date.parse(row.remind_at)) ||
    !['PENDING','CLAIMED','ACCEPTED','REJECTED','UNKNOWN','CANCELLED','SUPPRESSED'].includes(row.status) ||
    row.message_id!==undefined && typeof row.message_id!=='string')throw new ApiError(200,'INVALID_RESPONSE');
  return row;
}

// The operation identity is persisted with the original task before any write.
// Recovery reads that receipt; an unresolved write is never submitted with a new key.
export async function saveTaskNotification(actor:string,execution:string,request:NotificationRequest,signal:AbortSignal) {
  if(!executionId.test(execution) || !isNotificationRequest(request))throw new ApiError(422,'VALIDATION_ERROR');
  let receipt;
  try {receipt=await getOperation(actor,request.operationId,signal);}
  catch(error){if(!(error instanceof ApiError) || error.status!==404 || signal.aborted)throw error;}
  if(!receipt){
    const {recipient_id,remind_at}=request.preference;
    await coreRequest(`/me/executions/${encodeURIComponent(execution)}/notifications`,{
      method:'POST',signal,body:{recipient_id,...(remind_at?{remind_at}:{})},
      operationId:request.operationId,idempotencyKey:request.idempotencyKey,
    });
    receipt=await getOperation(actor,request.operationId,signal);
  }
  if(receipt.state==='NOT_APPLIED')throw new TaskStepNotApplied('notification',request.operationId);
  if(receipt.state!=='COMMITTED')throw new ApiError(202,'HTTP_202','','UNKNOWN');
  const row=await readTaskNotification(execution,signal);
  if(receipt.operation_type!=='task-notification.create' || receipt.result_ref?.type!=='task-notification' ||
    receipt.result_ref.id!==row.notification_id || receipt.result_ref.execution_id!==execution || row.recipient_id!==request.preference.recipient_id ||
    row.immediate!==(request.preference.remind_at===undefined) ||
    request.preference.remind_at && Date.parse(row.remind_at)!==Date.parse(request.preference.remind_at))
    throw new ApiError(409,'IDEMPOTENCY_CONFLICT');
  if(receipt.acknowledgement_state!=='ACKNOWLEDGED')await confirmOperation(actor,request.operationId,'OBJECT_VERIFIED',signal);
  window.dispatchEvent(new Event(operationReceiptsChanged));
  return row;
}

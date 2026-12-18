import {ApiError,coreRequest} from './core';
import {confirmOperation,getOperation,operationReceiptsChanged} from './operations';
import {TaskStepNotApplied} from './taskStepFailure';

export type ExecutionNameRequest={operationId:string;idempotencyKey:string;display_name:string};
type ExecutionName={execution_id:string;display_name:string;revision:number};
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export function validExecutionName(value:unknown):value is string {
  return typeof value==='string' && value===value.trim() && [...value].length>0 && [...value].length<=90 && !/[\x00-\x1f\x7f-\x9f]/.test(value);
}
export function isExecutionNameRequest(value:unknown):value is ExecutionNameRequest {
  const row=value as ExecutionNameRequest|null;
  return Boolean(row && uuid.test(row.operationId) && uuid.test(row.idempotencyKey) && validExecutionName(row.display_name));
}
export async function saveExecutionName(actor:string,execution:string,request:ExecutionNameRequest,signal:AbortSignal,beforeWrite?:()=>Promise<void>) {
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(execution) || !isExecutionNameRequest(request))throw new ApiError(422,'VALIDATION_ERROR');
  const path=`/me/executions/${encodeURIComponent(execution)}/display-name`;
  let receipt;
  try{receipt=await getOperation(actor,request.operationId,signal);}
  catch(error){if(!(error instanceof ApiError) || error.status!==404 || signal.aborted)throw error;}
  if(!receipt){
    if(beforeWrite) await beforeWrite();
    signal.throwIfAborted();
    await coreRequest(path,{method:'PUT',signal,body:{display_name:request.display_name},operationId:request.operationId,idempotencyKey:request.idempotencyKey});
    receipt=await getOperation(actor,request.operationId,signal);
  }
  if(receipt.state==='NOT_APPLIED')throw new TaskStepNotApplied('name',request.operationId);
  if(receipt.state!=='COMMITTED')throw new ApiError(202,'HTTP_202','','UNKNOWN');
  const row=await coreRequest<ExecutionName>(path,{signal});
  if(!row || row.execution_id!==execution || row.display_name!==request.display_name || !Number.isSafeInteger(row.revision) || row.revision<1 ||
    receipt.operation_type!=='execution.display-name.update' || receipt.result_ref?.type!=='execution-display-name' || receipt.result_ref.id!==execution ||
    receipt.result_ref.employee_id!==actor || !receipt.result_ref.revision || row.revision<receipt.result_ref.revision)throw new ApiError(409,'IDEMPOTENCY_CONFLICT');
  if(receipt.acknowledgement_state!=='ACKNOWLEDGED')
    await confirmOperation(actor,request.operationId,'OBJECT_VERIFIED',signal,...(beforeWrite?[beforeWrite] as const:[] as const));
  window.dispatchEvent(new Event(operationReceiptsChanged));
  return row;
}

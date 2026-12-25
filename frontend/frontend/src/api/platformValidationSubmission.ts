import {ValidationLookupInterrupted,acknowledgeValidationNotApplied,createValidationTask,isValidationCreateRequest,type ValidationCreateBody,type ValidationCreateRequest,type ValidationTask} from './platformValidation';
import {isNotificationPreference,type NotificationPreference} from './taskNotifications';

export class ValidationNotApplied extends Error {
  constructor(){super('任务未创建，请调整后重新提交。');}
}
export type ValidationSubmission={actor:string;brand:string;task:ValidationCreateRequest;taskAttempted:boolean};
const validID=(s:string)=>/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(s);
const storageError=()=>new Error('无法安全读取或保存原任务，请保留当前页面并核对，勿重新创建。');
function key(actor:string,brand:string){if(!validID(actor)||!validID(brand))throw storageError();return 'ops-platform-validation:'+actor+':'+brand;}
function validate(value:unknown,actor:string,brand:string):value is ValidationSubmission{
  const v=value as ValidationSubmission|null;
  return Boolean(v&&v.actor===actor&&v.brand===brand&&isValidationCreateRequest(v.task)&&typeof v.taskAttempted==='boolean'&&
    Object.keys(v).every(k=>['actor','brand','task','taskAttempted'].includes(k)));
}
export function getPendingValidation(actor:string,brand:string):ValidationSubmission|null{
  try{const raw=localStorage.getItem(key(actor,brand));if(raw===null)return null;const value:unknown=JSON.parse(raw);
    if(!validate(value,actor,brand))throw storageError();return value;
  }catch{throw storageError();}
}
function save(value:ValidationSubmission){
  if(!validate(value,value.actor,value.brand))throw storageError();
  const encoded=JSON.stringify(value);
  try{localStorage.setItem(key(value.actor,value.brand),encoded);if(localStorage.getItem(key(value.actor,value.brand))!==encoded)throw storageError();}
  catch{throw storageError();}
}
export function startValidationSubmission(actor:string,brand:string,body:Omit<ValidationCreateBody,'task_id'|'notification'>&{task_id?:string},preference?:NotificationPreference):ValidationSubmission{
  if(getPendingValidation(actor,brand))throw new Error('已有待核对任务，请先核对原任务。');
  if(Object.hasOwn(body,'notification')||preference&&(!isNotificationPreference(preference)||preference.kind!=='person'))throw storageError();
  const taskBody:ValidationCreateBody={...body,task_id:body.task_id??crypto.randomUUID(),...(preference?{notification:{recipient_id:preference.recipient_id,...(preference.remind_at?{remind_at:preference.remind_at}:{})}}:{})};
  const value:ValidationSubmission={actor,brand,task:{operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID(),body:taskBody},taskAttempted:false};
  save(value);return value;
}
function removeActive(stored:ValidationSubmission){
  const current=getPendingValidation(stored.actor,stored.brand);
  if(!current||JSON.stringify(current)!==JSON.stringify(stored))throw storageError();
  try{localStorage.removeItem(key(stored.actor,stored.brand));if(localStorage.getItem(key(stored.actor,stored.brand))!==null)throw storageError();}catch{throw storageError();}
}
async function releaseNotApplied(stored:ValidationSubmission,signal:AbortSignal){
  const receipt=await acknowledgeValidationNotApplied(stored.actor,stored.task.operationId,'platform-validation.task.create',signal);
  if(!receipt)return false;
  const historyKey=key(stored.actor,stored.brand)+':not-applied:'+stored.task.operationId;
  const encoded=JSON.stringify({submission:stored,receipt:{operation_id:receipt.operation_id,operation_type:receipt.operation_type,state:receipt.state,
    acknowledgement_state:receipt.acknowledgement_state,acknowledgement_mode:receipt.acknowledgement_mode,acknowledged_at:receipt.acknowledged_at}});
  try{localStorage.setItem(historyKey,encoded);if(localStorage.getItem(historyKey)!==encoded)throw storageError();}catch{throw storageError();}
  removeActive(stored);return true;
}
export async function resumeValidationSubmission(actor:string,brand:string,submission:ValidationSubmission,signal:AbortSignal):Promise<ValidationTask>{
  const stored=getPendingValidation(actor,brand);
  if(!stored||!validate(submission,actor,brand)||JSON.stringify(stored)!==JSON.stringify(submission))throw storageError();
  const first=!stored.taskAttempted;stored.taskAttempted=true;save(stored);submission.taskAttempted=true;
  let task:ValidationTask;
  try{task=await createValidationTask(actor,brand,stored.task,first,signal);}
  catch(error){
    if(first && signal.aborted && error instanceof ValidationLookupInterrupted){
      const current=getPendingValidation(actor,brand);
      if(!current || JSON.stringify(current)!==JSON.stringify(stored))throw storageError();
      save({...stored,taskAttempted:false});
      submission.taskAttempted=false;
      throw error;
    }
    signal.throwIfAborted();
    if(await releaseNotApplied(stored,signal))throw new ValidationNotApplied();
    throw error;
  }
  removeActive(stored);return task;
}

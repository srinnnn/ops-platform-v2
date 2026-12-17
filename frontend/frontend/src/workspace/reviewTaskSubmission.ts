import {saveExecutionName,validExecutionName,type ExecutionNameRequest} from '../api/executionNames';
import {saveTaskNotification,isNotificationPreference,isNotificationRequest,type NotificationPreference,type NotificationRequest} from '../api/taskNotifications';
import {platformTasksChanged} from '../api/platformTasks';
import {ApiError,coreRequest} from '../api/core';
import {readTaskNotification} from '../api/taskNotifications';
import {getOperation,listOperations,openOperations,receiptOccupiesGate} from '../api/operations';
import {registeredReviewTool,reviewRequest} from './reviewEnrollment';

export type ReviewScope={employee_id:string;brand_id:string;application_id:string;shop_id:string};
export type ReviewFlow={taskName:string;plannedTime:string|null;notification?:NotificationPreference;onSubmitted?:()=>void};
export type ReviewTask={task_id:string;employee_id:string;brand_id:string;application_id:string;shop_id:string;standard_sha256:string;execution_id?:string;scheduled_for?:string;schedule_id?:string;state:string;
  file_archive?:{inputs?:{state?:string};output?:unknown};execution_rejection?:{outcome:string;code:string;due_at?:string}};
type Journal={scope:ReviewScope;key:string;input:string;due:string|null;name:ExecutionNameRequest;notification?:NotificationRequest;task_id?:string;attempted:boolean;execution_id?:string};
function storageKey(scope:ReviewScope){
  if(!registeredReviewTool(scope.brand_id,scope.application_id)||!scope.employee_id||!scope.shop_id)throw Error('任务范围无效。');
  return 'ops-three-brand-review:'+JSON.stringify([scope.employee_id,scope.brand_id,scope.application_id,scope.shop_id]);
}
export function readReviewSubmission(scope:ReviewScope,taskId?:string):Journal|null{
  let raw=localStorage.getItem(storageKey(scope));
  if(taskId&&raw&&JSON.parse(raw).task_id!==taskId)raw=null;
  if(raw===null&&taskId)raw=localStorage.getItem(storageKey(scope)+':completed:'+taskId);
  if(raw===null)return null;
  const v=JSON.parse(raw) as Journal;
  if(!v||JSON.stringify(v.scope)!==JSON.stringify(scope)||!validExecutionName(v.name?.display_name)||
    !/^[a-f0-9]{64}$/.test(v.input)||typeof v.attempted!=='boolean'||typeof v.key!=='string'||
    (v.notification!==undefined&&!isNotificationRequest(v.notification))||
    (v.due!==null&&!Number.isFinite(Date.parse(v.due))))throw Error('无法核对原任务提交记录，请保留原页面。');
  return v;
}
function save(value:Journal){const key=storageKey(value.scope),raw=JSON.stringify(value),previous=localStorage.getItem(key);if(previous&&JSON.parse(previous).key!==value.key)throw Error('另有原提交待核对，不能覆盖其记录。');localStorage.setItem(key,raw);if(localStorage.getItem(key)!==raw)throw Error('无法保存原任务，请保留当前页面。');}
function executionNotApplied(task:ReviewTask,due:string|null){
  const fact=task.execution_rejection;
  if(task.execution_id||task.schedule_id||task.state!=='PREPARED'||task.file_archive?.inputs?.state!=='VERIFIED'||!fact||
    fact.outcome!=='NOT_APPLIED'||!['NOT_SUBMITTED','UNAUTHENTICATED','PERMISSION_DENIED','VALIDATION_ERROR',
      'REVIEW_SCHEDULE_OUTSIDE_BINDING','REVIEW_SCHEDULE_OUTSIDE_ENVELOPE','SCHEMA_UNSUPPORTED'].includes(fact.code)||
    Object.keys(fact).some(key=>!['outcome','code','due_at'].includes(key)))return false;
  // This fact is emitted by the owner GET only after Core verifies no execution.
  // A local abort, HTTP error or missing execution_id alone never permits replay.
  if(fact.code==='NOT_SUBMITTED'&&fact.due_at===undefined&&task.scheduled_for===undefined)return true;
  const zoned=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
  return due===null?fact.due_at===undefined&&task.scheduled_for===undefined:typeof fact.due_at==='string'&&
    zoned.test(fact.due_at)&&zoned.test(task.scheduled_for??'')&&Date.parse(fact.due_at)===Date.parse(due)&&Date.parse(task.scheduled_for??'')===Date.parse(due);
}
export function assertReviewTask(scope:ReviewScope,task:ReviewTask,id?:string){
  if(!task||!task.task_id||id&&task.task_id!==id||task.employee_id!==scope.employee_id||task.brand_id!==scope.brand_id||
    task.application_id!==scope.application_id||task.shop_id!==scope.shop_id||!/^[a-f0-9]{64}$/.test(task.standard_sha256))throw Error('任务与当前员工、品牌或店铺不符。');
  return task;
}
async function exclusive<T>(scope:ReviewScope,work:()=>Promise<T>){
  if(!navigator.locks)throw Error('无法安全保存本次提交，请保留当前页面。');
  return navigator.locks.request(storageKey(scope),{ifAvailable:true},lock=>{if(!lock)throw Error('原任务正在另一页面提交，请回原页面核对。');return work();});
}
export class BapeMappingRejected extends Error {}

export async function prepareReviewTask<T extends ReviewTask>(scope:ReviewScope,input:unknown,flow:ReviewFlow,create:(key:string)=>Promise<T>,signal:AbortSignal,newOnly=false,resume?:{key:string;task?:string}):Promise<T>{
  const bytes=new TextEncoder().encode(JSON.stringify(input));
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
  return exclusive(scope,async()=>{
    let value=readReviewSubmission(scope);
    if(resume&&(!value||value.key!==resume.key||resume.task&&value.task_id!==resume.task))
      throw Error('当前店铺没有匹配的原提交，请到任务记录核对。');
    if(newOnly&&value)throw Error('已有原提交待核对，恢复记录不会新增电脑授权。请从原任务继续。');
    if(value&&(value.name.display_name!==flow.taskName||value.due!==(flow.plannedTime?new Date(flow.plannedTime).toISOString():null)||JSON.stringify(value.notification?.preference)!==JSON.stringify(flow.notification)))throw Error('原任务设置已保存，请从原任务继续核对，不能改写为另一任务。');
    if(value&&value.input!==hash)throw Error('已有原提交待核对，请保持同一原表和选择，勿另建任务。');
    if(value?.task_id)return assertReviewTask(scope,await reviewRequest('tasks/'+encodeURIComponent(value.task_id),signal),value.task_id) as T;
    const fresh=!value;
    if(!value){
      if(!validExecutionName(flow.taskName)||flow.notification&&!isNotificationPreference(flow.notification)||flow.plannedTime&&Date.parse(flow.plannedTime)<=Date.now())throw Error('请核对任务名称、时间和提醒。');
      value={scope:{...scope},input:hash,key:crypto.randomUUID(),due:flow.plannedTime?new Date(flow.plannedTime).toISOString():null,
        name:{display_name:flow.taskName,operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID()},attempted:false,
        ...(flow.notification?{notification:{preference:structuredClone(flow.notification),operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID()}}:{})};
      save(value);
    }
    signal.throwIfAborted();
    let task:T;
    try{
      task=await create(value.key);
    }catch(error){
      if(!(error instanceof BapeMappingRejected))throw error;
      // A rejection on replay says nothing about the outcome of the first request.
      const key=storageKey(scope);
      if(!fresh||!['bape','aape'].includes(registeredReviewTool(scope.brand_id,scope.application_id)??'')||
        localStorage.getItem(key)!==JSON.stringify(value))
        throw Error('原提交结果尚未确认。');
      localStorage.removeItem(key);
      throw error;
    }
    assertReviewTask(scope,task);
    value.task_id=task.task_id;save(value);return task as T;
  });
}
export async function confirmReviewTask<T extends ReviewTask>(scope:ReviewScope,task:T,signal:AbortSignal):Promise<T>{
  return exclusive(scope,async()=>{
    let value=readReviewSubmission(scope,task.task_id);
    if(!value||value.task_id!==task.task_id)throw Error('缺少原任务设置，请回原提交核对。');
    let current=assertReviewTask(scope,await reviewRequest('tasks/'+encodeURIComponent(task.task_id),signal),task.task_id);
    if(current.standard_sha256!==task.standard_sha256)throw Error('原任务标准已变化，请核对原任务。');
    if(!current.execution_id){
      if(value.attempted&&!executionNotApplied(current,value.due))throw Error('原执行请求结果尚未确认，请继续核对原任务，不会重复执行。');
      signal.throwIfAborted();
      value={...value,attempted:true};save(value);
      current=assertReviewTask(scope,await reviewRequest('tasks/'+encodeURIComponent(task.task_id)+(value.due?'/schedule':'/dispatch'),signal,value.due?{due_at:value.due}:undefined,undefined,'POST'),task.task_id);
    }
    if(!current.execution_id||value.execution_id&&value.execution_id!==current.execution_id||value.due&&(!current.schedule_id||Date.parse(current.scheduled_for??'')!==Date.parse(value.due)))throw Error('原执行记录尚未核实，请继续核对原任务。');
    value.execution_id=current.execution_id;save(value);
    await saveExecutionName(scope.employee_id,current.execution_id,value.name,signal);
    if(value.notification)await saveTaskNotification(scope.employee_id,current.execution_id,value.notification,signal);
    const history=storageKey(scope)+':completed:'+task.task_id,raw=JSON.stringify(value);
    localStorage.setItem(history,raw);if(localStorage.getItem(history)!==raw)throw Error('无法保全原任务记录，请保留页面。');
    if(readReviewSubmission(scope)?.task_id===task.task_id)localStorage.removeItem(storageKey(scope));
    window.dispatchEvent(new Event(platformTasksChanged));return current as T;
  });
}
export async function reviewSettingsConfirmed(scope:ReviewScope,task:ReviewTask,signal:AbortSignal){
  if(!task.execution_id)return false;
  const name=await coreRequest<{execution_id:string;display_name:string;revision:number}>('/me/executions/'+encodeURIComponent(task.execution_id)+'/display-name',{signal});
  if(name.execution_id!==task.execution_id||!validExecutionName(name.display_name))return false;
  let notification;
  try{notification=await readTaskNotification(task.execution_id,signal);}catch(e){if(!(e instanceof ApiError)||e.status!==404||e.code!=='RESOURCE_NOT_FOUND')throw e;}
  const pending=readReviewSubmission(scope);
  if(pending?.task_id===task.task_id && pending.notification)return false;
  let named=false,notified=!notification,cursor:string|null=null;const seen=new Set<string>();
  for(let i=0;i<100;i++){
    const page=await listOperations(scope.employee_id,'recent',cursor,signal);
    for(const receipt of page.items){const ref=receipt.result_ref;
      if(receipt.state!=='COMMITTED'||receipt.acknowledgement_state!=='ACKNOWLEDGED'||!ref||ref.employee_id!==scope.employee_id||ref.brand_id!==scope.brand_id||ref.application_id!==scope.application_id||ref.module_id!=='P4')continue;
      if(receipt.operation_type==='execution.display-name.update'&&ref.id===task.execution_id&&ref.revision===name.revision)named=true;
      // Claiming and sending advance the same notification's revision after registration.
      if(notification && ref.type==='task-notification' && ref.id===notification.notification_id &&
        ref.execution_id===task.execution_id && typeof ref.revision==='number' && Number.isSafeInteger(ref.revision) &&
        ref.revision>0 && ref.revision<=notification.revision &&
        ['task-notification.create','task-notification.cancel','task-notification.retry'].includes(receipt.operation_type))notified=true;
    }
    cursor=page.next_cursor;if(cursor===null)break;if(seen.has(cursor))return false;seen.add(cursor);
  }
  return named&&notified&&!(await openOperations(scope.employee_id,signal)).some(receiptOccupiesGate);
}
// A fresh NOT_APPLIED receipt permits only the failed metadata step to obtain a new key.
export async function renewReviewSetting(scope:ReviewScope,taskId:string,step:'name'|'notification',signal:AbortSignal){
  return exclusive(scope,async()=>{
    const value=readReviewSubmission(scope,taskId),item=value?.[step];if(!value||!item)throw Error('缺少原任务设置。');
    const receipt=await getOperation(scope.employee_id,item.operationId,signal);
    if(receipt.state!=='NOT_APPLIED'||receipt.operation_type!==(step==='name'?'execution.display-name.update':'task-notification.create'))throw Error('原操作尚未确认未生效，请继续核对。');
    const replacement={...item,operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID()};
    save({...value,[step]:replacement});
  });
}

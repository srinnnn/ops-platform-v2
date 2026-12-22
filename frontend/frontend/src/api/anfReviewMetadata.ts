import {anfCanonical, assertAnfScope,readAnfTask,normalizeAnfSchedule, type AnfScope} from './anfReview';
import {ApiError} from './core';
import {isExecutionNameRequest, saveExecutionName, validExecutionName, type ExecutionNameRequest} from './executionNames';
import {isNotificationPreference, isNotificationRequest, saveTaskNotification, type NotificationPreference, type NotificationRequest} from './taskNotifications';
import {getOperation} from './operations';
import {TaskStepNotApplied} from './taskStepFailure';

export type AnfTaskMetadata = {version:1; scope:AnfScope; submissionKey:string; name:ExecutionNameRequest; notification?:NotificationRequest};
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
function key(scope:AnfScope, submissionKey:string) {
  assertAnfScope(scope);
  if (!uuid.test(submissionKey)) throw new Error('原任务的提交记录无效，请先核对原任务。');
  return 'portal:anf-review:metadata:'+anfCanonical([scope.employee_id,scope.brand_id,scope.application_id,scope.shop_id,submissionKey]);
}
export function readAnfTaskMetadata(scope:AnfScope, submissionKey:string):AnfTaskMetadata|null {
  const raw=localStorage.getItem(key(scope,submissionKey));
  if (raw===null) return null;
  let value:AnfTaskMetadata;
  try {value=JSON.parse(raw);} catch {throw new Error('原任务设置无法安全读取，请保留原记录。');}
  if (value?.version!==1 || value.submissionKey!==submissionKey || anfCanonical(value.scope)!==anfCanonical(scope) ||
      !isExecutionNameRequest(value.name) || value.notification!==undefined&&!isNotificationRequest(value.notification))
    throw new Error('原任务设置与当前员工或品牌不符，请保留原记录。');
  return value;
}
async function exclusive<T>(scope:AnfScope, submissionKey:string, run:()=>Promise<T>) {
  if (!navigator.locks) throw new Error('当前浏览器无法保护原任务设置，请使用公司支持的 Chrome。');
  return navigator.locks.request(key(scope,submissionKey),{ifAvailable:true,mode:'exclusive'},lock=>{
    if (!lock) throw new Error('原任务设置正在另一个页面核对，请回到原页面。');
    return run();
  });
}
export async function prepareAnfTaskMetadata(scope:AnfScope, submissionKey:string, displayName:string,
    notification?:NotificationPreference):Promise<AnfTaskMetadata> {
  return exclusive(scope,submissionKey,async ()=>{
    const original=readAnfTaskMetadata(scope,submissionKey);
    if (original) return original;
    if (!validExecutionName(displayName) || notification!==undefined&&!isNotificationPreference(notification))
      throw new Error('请先核对任务名称和提醒设置。');
    const value:AnfTaskMetadata={version:1,scope:{...scope},submissionKey,
      name:{display_name:displayName,operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID()},
      ...(notification?{notification:{preference:notification,operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID()}}:{})};
    const encoded=JSON.stringify(value), storage=key(scope,submissionKey);
    localStorage.setItem(storage,encoded);
    if (localStorage.getItem(storage)!==encoded) throw new Error('无法保存原任务设置，尚未提交任务，请检查浏览器存储。');
    return value;
  });
}
export async function confirmAnfTaskMetadata(scope:AnfScope, submissionKey:string, executionId:string, signal:AbortSignal, beforeWrite?:()=>Promise<void>) {
  return exclusive(scope,submissionKey,async ()=>{
    const original=readAnfTaskMetadata(scope,submissionKey);
    if (!original) throw new Error('缺少原任务设置，请保留任务并核对我的操作。');
    signal.throwIfAborted();
    // Existing public helpers first read the original operation receipt and then
    // verify the same object, so reconnecting never creates new operation keys.
    const guard=beforeWrite ? [beforeWrite] as const : [] as const;
    await saveExecutionName(scope.employee_id,executionId,original.name,signal,...guard);
    if (original.notification) {
      const checks=beforeWrite ? [undefined,beforeWrite] as const : [] as const;
      await saveTaskNotification(scope.employee_id,executionId,original.notification,signal,...checks);
    }
    return original;
  });
}

export async function reviseUnsubmittedAnfReminder(scope:AnfScope,submissionKey:string,taskId:string,oldDue:string,newDue:string,remindAt:string,signal:AbortSignal){
  return exclusive(scope,submissionKey,async()=>{
    const original=readAnfTaskMetadata(scope,submissionKey),due=normalizeAnfSchedule(newDue),reminder=normalizeAnfSchedule(remindAt);
    if(!original?.notification||Date.parse(reminder)<=Date.now()||Date.parse(reminder)>Date.parse(due))
      throw new Error('请重新确认未来的提醒时间，且不能晚于新的计划执行时间。');
    const task=await readAnfTask(scope,taskId,signal);
    if(!task.schedule_rejection||task.execution_id||task.schedule_id||normalizeAnfSchedule(task.schedule_rejection.due_at)!==normalizeAnfSchedule(oldDue))
      throw new Error('原排期尚未确认未生效，不能修改提醒设置。');
    // This path precedes execution creation. An existing or unknown receipt
    // cannot be given another body, even if a second tab requests a correction.
    for(const operation of [original.name,original.notification]){
      try{await getOperation(scope.employee_id,operation.operationId,signal);throw new Error('原任务设置已提交，请先核对原操作，不能改写提醒。');}
      catch(cause){if(!(cause instanceof ApiError)||cause.status!==404||cause.code!=='RESOURCE_NOT_FOUND')throw cause;}
    }
    signal.throwIfAborted();
    if(anfCanonical(readAnfTaskMetadata(scope,submissionKey))!==anfCanonical(original))throw new Error('原任务设置已变化，请重新核对。');
    const storage=key(scope,submissionKey),history=storage+':schedule-rejected:'+encodeURIComponent(normalizeAnfSchedule(oldDue))+':'+encodeURIComponent(anfCanonical(original.notification.preference));
    const before=JSON.stringify(original),previous=localStorage.getItem(history);
    if(previous!==null&&previous!==before)throw new Error('原提醒设置记录不一致，请保留原任务。');
    localStorage.setItem(history,before);if(localStorage.getItem(history)!==before)throw new Error('无法保留原提醒设置，尚未修改任务。');
    const value={...original,notification:{...original.notification,preference:{...original.notification.preference,remind_at:reminder}}};
    const encoded=JSON.stringify(value);localStorage.setItem(storage,encoded);
    if(localStorage.getItem(storage)!==encoded)throw new Error('无法保存新提醒设置，尚未继续排期。');
    return value;
  });
}
export async function renewUnappliedAnfMetadata(scope:AnfScope, submissionKey:string, failure:TaskStepNotApplied, signal:AbortSignal) {
  return exclusive(scope,submissionKey,async ()=>{
    const original=readAnfTaskMetadata(scope,submissionKey);
    const field=failure.step==='name'?'name':'notification';
    const previous=original?.[field];
    if (!original || !previous || previous.operationId!==failure.operationId)
      throw new Error('原任务设置与未保存项目不符，请先核对原任务。');
    const receipt=await getOperation(scope.employee_id,previous.operationId,signal);
    signal.throwIfAborted();
    if (receipt.state!=='NOT_APPLIED' || receipt.operation_type!==(field==='name'?'execution.display-name.update':'task-notification.create'))
      throw new Error('尚未确认原设置未保存，请先核对原操作。');
    if (anfCanonical(readAnfTaskMetadata(scope,submissionKey))!==anfCanonical(original))
      throw new Error('原任务设置已变化，请回原页面核对。');
    const replacement={...original,[field]:{...previous,operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID()}};
    const encoded=JSON.stringify(replacement),storage=key(scope,submissionKey);
    localStorage.setItem(storage,encoded);
    if (localStorage.getItem(storage)!==encoded) throw new Error('无法保存重新登记的设置，尚未继续写入。');
    return replacement as AnfTaskMetadata;
  });
}

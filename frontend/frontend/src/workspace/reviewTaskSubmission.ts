import {saveExecutionName,validExecutionName,type ExecutionNameRequest} from '../api/executionNames';
import {saveTaskNotification,isNotificationPreference,isNotificationRequest,type NotificationPreference,type NotificationRequest} from '../api/taskNotifications';
import {onlineReviewComputers,registerBapeStart,registerConfirmedComputer} from '../api/anfReviewStart';
import {approveCouponBrowser,browserKey,isBrowserCoupon,readCouponApproval,verifyCouponBrowser} from '../api/couponReviewStart';
import {usesComputer,type ComputerIntent} from './ReviewComputerChoice';
import {referenceId} from '../api/p4';
import {platformTasksChanged} from '../api/platformTasks';
import {ApiError,coreRequest} from '../api/core';
import {confirmsReviewNotice,sameReviewNotice} from './reviewSettings';
import {readTaskNotification} from '../api/taskNotifications';
import {getOperation,listOperations,openOperations,receiptOccupiesGate} from '../api/operations';
import {registeredReviewTool,reviewRequest} from './reviewEnrollment';
import {TaskStepNotApplied} from '../api/taskStepFailure';

export type ReviewScope={employee_id:string;brand_id:string;application_id:string;shop_id:string};
export type ReviewFlow={taskName:string;plannedTime:string|null;notification?:NotificationPreference;onSubmitted?:()=>void;bapeBrowser?:string};
export type ReviewTask={operation?:string;task_id:string;employee_id:string;brand_id:string;application_id:string;shop_id:string;standard_sha256:string;execution_id?:string;scheduled_for?:string;schedule_id?:string;state:string;
  export_confirmed?:boolean;file_archive?:{inputs?:{state?:string};output?:unknown};execution_rejection?:{outcome:string;code:string;due_at?:string}};
type Journal={scope:ReviewScope;key:string;input:string;due:string|null;name:ExecutionNameRequest;notification?:NotificationRequest;task_id?:string;attempted:boolean;execution_id?:string;
  legacyBapeLinked?:true;bapeBrowser?:string;couponBrowser?:string;couponStartAttempted?:true;computerPending?:boolean;bapeStartAttempted?:boolean;notificationAttempted?:boolean};
export class ReviewNoticeCorrection extends Error {}
export class BapeMappingNotCreated extends Error {}
export class BapeMappingRejected extends Error {}
export class BapeComputerUnavailable extends Error {}
export class BapeOriginalSubmission extends Error {
  constructor(readonly taskId:string){super('已找到先前提交的核价任务，请在原任务继续。');}
}

type RestoreOriginal=(taskId:string)=>Promise<void>;
async function checkLegacyBape(value:Journal,signal:AbortSignal,sha256?:unknown,restoreOriginal?:RestoreOriginal){
  const pending='上次核价的提交结果待确认。已保留原表和提交记录，暂不重复创建。';
  if(value.task_id!==undefined||value.execution_id!==undefined||value.attempted||
    value.bapeStartAttempted||value.notificationAttempted||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value.key))
    throw Error(pending);
  const {employee_id,brand_id,application_id,shop_id}=value.scope;
  const query=new URLSearchParams({brand_id,application_id,shop_id,idempotency_key:value.key});
  const receipt=await reviewRequest('bape/price-verifications/submission?'+query,
    AbortSignal.any([signal,AbortSignal.timeout(10000)])).catch(()=>null);
  signal.throwIfAborted();
  if(receipt?.employee_id!==employee_id||receipt.brand_id!==brand_id||receipt.application_id!==application_id||
    receipt.shop_id!==shop_id||receipt.idempotency_key!==value.key||
    JSON.stringify(readReviewSubmission(value.scope))!==JSON.stringify(value))throw Error(pending);
  if(receipt.state==='NOT_FOUND'&&receipt.task_id===null)return;
  if(receipt.state!=='FOUND'||typeof receipt.task_id!=='string'||!/^[0-9a-f]{32}$/.test(receipt.task_id))throw Error(pending);
  if(value.bapeBrowser){
    const detail=await reviewRequest('bape/price-verifications/'+receipt.task_id,
      AbortSignal.any([signal,AbortSignal.timeout(10000)])).catch(()=>null);
    signal.throwIfAborted();
    if(detail?.task_id!==receipt.task_id||detail.tool!=='bape'||detail.operation!=='price_review'||
      detail.export_confirmed!==true||detail.standard_sha256!==sha256||
      JSON.stringify(readReviewSubmission(value.scope))!==JSON.stringify(value))throw Error(pending);
    let task=assertReviewTask(value.scope,detail,receipt.task_id);
    if(task.state==='AWAITING_ORIGINAL'){
      if(!restoreOriginal||task.execution_id||task.schedule_id||!['NOT_STAGED','PENDING'].includes(task.file_archive?.inputs?.state??''))
        throw Error('已找到原任务，原表回执尚未核实。请保留原表，暂不重复提交。');
      // A lost create response can leave a task without its workbook. Restore only
      // the exact original to the existing task. Read back even after a lost PUT.
      try{await restoreOriginal(task.task_id);}catch{signal.throwIfAborted();}
      const restored=await reviewRequest('bape/price-verifications/'+task.task_id,
        AbortSignal.any([signal,AbortSignal.timeout(10000)])).catch(()=>null);
      signal.throwIfAborted();
      if(restored?.state!=='PREPARED'||restored.tool!=='bape'||restored.operation!=='price_review'||
        restored.execution_id||restored.schedule_id||restored.standard_sha256!==sha256||
        restored.export_confirmed!==true||restored.file_archive?.inputs?.state!=='VERIFIED'||
        JSON.stringify(readReviewSubmission(value.scope))!==JSON.stringify(value))throw Error(pending);
      task=assertReviewTask(value.scope,restored,task.task_id);
    }
    save({...value,task_id:task.task_id});
    return task;
  }
  // Reconnect the original employee task without granting it a new browser or dispatching it.
  save({...value,task_id:receipt.task_id,legacyBapeLinked:true});
  throw new BapeOriginalSubmission(receipt.task_id);
}

// A matching task detail can retire the pending slot only after a confirmed terminal state.
// Keep the original journal in the same per-task archive as normal submissions.
export async function archiveLegacyBape(task:ReviewTask & {tool?:string},signal:AbortSignal){
  const {employee_id,brand_id,application_id,shop_id,execution_id,task_id}=task;
  if(registeredReviewTool(brand_id,application_id)!=='bape'||shop_id!=='22'||!employee_id||
    task.tool!=='bape'||task.operation!=='price_review'||!referenceId(task_id)||!referenceId(execution_id)||
    !['COMPLETED','INCOMPLETE','FAILED','CANCELLED'].includes(task.state))return;
  const scope={employee_id,brand_id,application_id,shop_id};
  const pending=readReviewSubmission(scope);
  if(pending?.legacyBapeLinked!==true||pending.task_id!==task_id||pending.bapeBrowser||pending.attempted||
    pending.execution_id||pending.bapeStartAttempted||pending.notificationAttempted)return;
  await exclusive(scope,async()=>{
    signal.throwIfAborted();
    if(JSON.stringify(readReviewSubmission(scope))!==JSON.stringify(pending))return;
    const key=storageKey(scope),history=key+':completed:'+task_id;
    const raw=JSON.stringify({...pending,execution_id});
    const previous=localStorage.getItem(history);
    if(previous!==null&&previous!==raw)return;
    localStorage.setItem(history,raw);
    if(localStorage.getItem(history)===raw&&JSON.stringify(readReviewSubmission(scope))===JSON.stringify(pending))
      localStorage.removeItem(key);
  });
}

function validateTime(due:string|null,notice?:NotificationPreference){
  if(due&&Date.parse(due)<=Date.now())throw Error('计划时间已过，未提交排期。请重新选择未来的计划时间。');
  if(due&&notice?.remind_at&&(!(Date.parse(notice.remind_at)>Date.now()&&Date.parse(notice.remind_at)<=Date.parse(due))))
    throw new ReviewNoticeCorrection('提醒时间已过或晚于计划时间，请重新选择提醒时间。');
}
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
    v.bapeBrowser!==undefined&&(registeredReviewTool(scope.brand_id,scope.application_id)!=='bape'||scope.shop_id!=='22'||
      typeof v.bapeBrowser!=='string'||!/^[a-f0-9]{32}:[a-f0-9]{32}:[1-9]\d*$/.test(v.bapeBrowser))||
    v.couponBrowser!==undefined&&(!isBrowserCoupon(scope,'coupon')||v.due!==null||v.computerPending!==true||
      typeof v.couponBrowser!=='string'||!/^[a-f0-9]{32}:[a-f0-9]{32}:[1-9]\d*$/.test(v.couponBrowser))||
    v.couponStartAttempted!==undefined&&(v.couponStartAttempted!==true||!v.couponBrowser||!v.task_id||!v.execution_id)||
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
function checkSelection(intent:ComputerIntent){
  if(!intent.stillSelected())throw Error('执行电脑已变化，请重新选择原电脑“'+intent.computer.device_name+'”后核对原任务。');
}
async function verifyBapeComputer(scope:ReviewScope,intent:ComputerIntent,due:string|null,signal:AbortSignal){
  const rows=await onlineReviewComputers(scope.employee_id,AbortSignal.any([signal,AbortSignal.timeout(10000)]))
    .catch(()=>{throw new BapeComputerUnavailable('无法核实指定电脑，尚未创建任务。请刷新电脑列表。');});
  signal.throwIfAborted();
  const selected=intent.computer;
  if(!intent.stillSelected()||selected.employee_id!==scope.employee_id||selected.bape_ready!==true||intent.operation!=='price_review'||
    !rows.some(row=>row.binding_id===selected.binding_id&&row.resource_id===selected.resource_id&&
      row.resource_generation===selected.resource_generation&&row.bape_ready===true&&Date.parse(row.expires_at)>(due?Date.parse(due):Date.now())))
    throw new BapeComputerUnavailable('指定电脑已离线、配置变化或授权到期，尚未创建任务。请刷新电脑列表后重新选择。');
}
async function inputHash(input:unknown){
  const bytes=new TextEncoder().encode(JSON.stringify(input));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
}
// Portal 101 retained only a digest. BAPE rejects duplicate columns before creating a task.
// Reconstruct only that invalid input within the old preview, never infer rejection from a missing task ID or a network error.
async function rejectedDuplicateColumns(value:Journal,input:unknown,signal:AbortSignal){
  if(registeredReviewTool(value.scope.brand_id,value.scope.application_id)!=='bape'||
    value.task_id!==undefined||value.execution_id!==undefined||value.attempted||value.notificationAttempted!==false||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value.key))return false;
  const file=input as {sha256?:unknown;mapping?:unknown};
  if(typeof file?.sha256!=='string'||!/^[a-f0-9]{64}$/.test(file.sha256)||typeof file.mapping!=='string')return false;
  let next:{sheet:string;header_row:number;code_column:number;price_column:number;product_column?:number;grain:string};
  try{next=JSON.parse(file.mapping);}catch{return false;}
  if(typeof next?.sheet!=='string'||!next.sheet.trim()||!['SKU','PLU'].includes(next.grain)||
    !Number.isInteger(next.header_row)||next.header_row<1||next.header_row>100)return false;
  const columns=[next.code_column,next.price_column];
  if(next.product_column!==undefined)columns.push(next.product_column);
  if(columns.some(n=>!Number.isInteger(n)||n<1||n>16384)||new Set(columns).size!==columns.length)return false;
  const headers=new Set<number>([1,next.header_row]);
  function candidate(header_row:number,grain:string,code_column:number,price_column:number,product_column?:number){
    const mapping=JSON.stringify({sheet:next.sheet,header_row,code_column,price_column,grain,product_column});
    return inputHash({sha256:file.sha256,mapping});
  }
  const common:Promise<string>[]=[];
  for(const header of headers)for(const grain of ['SKU','PLU']){
    for(let i=0;i<=40;i++){
      common.push(candidate(header,grain,i,i));
      if(i)common.push(candidate(header,grain,i,0),candidate(header,grain,0,i));
    }
  }
  if((await Promise.all(common)).includes(value.input))return true;
  // The old optional PLU column only appeared in SKU mode. Bound concurrent work to one preview column.
  for(const header of headers)for(let repeated=1;repeated<=40;repeated++){
    signal.throwIfAborted();
    const group:Promise<string>[]=[];
    for(let other=1;other<=40;other++){
      group.push(candidate(header,'SKU',repeated,repeated,other));
      if(other!==repeated)group.push(candidate(header,'SKU',repeated,other,repeated),candidate(header,'SKU',other,repeated,repeated));
    }
    if((await Promise.all(group)).includes(value.input))return true;
  }
  return false;
}
export async function prepareReviewTask<T extends ReviewTask>(scope:ReviewScope,input:unknown,flow:ReviewFlow,create:(key:string)=>Promise<T>,signal:AbortSignal,selection?:{intent?:ComputerIntent;confirmed:{current?:ComputerIntent}},restoreOriginal?:RestoreOriginal):Promise<T>{
  const hash=await inputHash(input);
  return exclusive(scope,async()=>{
    let value=readReviewSubmission(scope);
    const fresh=value===null;
    let legacy:Journal|undefined;
    let originalKey:string|undefined;
    if(flow.bapeBrowser!==undefined){
      if(registeredReviewTool(scope.brand_id,scope.application_id)!=='bape'||scope.shop_id!=='22'||selection||
        !/^[a-f0-9]{32}:[a-f0-9]{32}:[1-9]\d*$/.test(flow.bapeBrowser))throw Error('核价浏览器与店铺不符。');
      if(value&&!value.bapeBrowser){
        if(value.task_id&&/^[a-f0-9]{32}$/.test(value.task_id))throw new BapeOriginalSubmission(value.task_id);
        await checkLegacyBape(value,signal);
        signal.throwIfAborted();
        // The previous request can still arrive after a negative lookup. Keep its key.
        originalKey=value.key;
        legacy=value;
        value=null;
      }
      if(value&&(value.task_id||value.execution_id||value.attempted||!value.key))throw Error('已有原提交待核对，请从原任务继续。');
    }
    if(value&&value.bapeBrowser!==flow.bapeBrowser)throw Error('原提交的采集浏览器已变化，请在原浏览器继续。');
    if(value&&!value.bapeBrowser&&value.input!==hash&&await rejectedDuplicateColumns(value,input,signal)){
      signal.throwIfAborted();
      if(JSON.stringify(readReviewSubmission(scope))!==JSON.stringify(value))throw Error('原提交已更新，请先核对任务记录。');
      originalKey=value.key;
      value=null;
    }
    if(value&&(value.name.display_name!==flow.taskName||value.due!==(flow.plannedTime?new Date(flow.plannedTime).toISOString():null)||JSON.stringify(value.notification?.preference)!==JSON.stringify(flow.notification)))throw Error('原任务设置已保存，请从原任务继续核对，不能改写为另一任务。');
    if(value&&value.input!==hash)throw Error('已有原提交待核对，请保持同一原表和选择，勿另建任务。');
    const previous=selection?.confirmed.current;
    if(value&&previous&&previous.key===value.key)checkSelection(previous);
    const selected=selection?.intent;
    const couponBrowser=selected?.computer.client==='chrome'?browserKey(selected.computer):undefined;
    if(value&&value.couponBrowser!==couponBrowser)throw Error('原任务的执行方式已变化，请从原任务继续核对。');
    if(couponBrowser&&selected){
      if(!isBrowserCoupon(scope,selected.operation)||flow.plannedTime!==null||
        (input as {operation?:string})?.operation!=='coupon'||selected.computer.employee_id!==scope.employee_id)
        throw Error('浏览器仅可领取本人立即执行的 RAPIDO 优惠券任务。');
      if(!value?.task_id)await verifyCouponBrowser(scope.employee_id,couponBrowser,signal);
      checkSelection(selected);
    }
    if(value?.task_id)return assertReviewTask(scope,await reviewRequest('tasks/'+encodeURIComponent(value.task_id),signal),value.task_id) as T;
    if(value?.bapeBrowser){
      const existing=await checkLegacyBape(value,signal,(input as {sha256?:unknown})?.sha256,restoreOriginal);
      if(existing)return existing as T;
      signal.throwIfAborted();
      if(JSON.stringify(readReviewSubmission(scope))!==JSON.stringify(value))throw Error('原提交已更新，请先核对任务记录。');
    }
    const chosen=value?previous:selection?.intent;
    if(chosen&&registeredReviewTool(scope.brand_id,scope.application_id)==='bape')
      await verifyBapeComputer(scope,chosen,flow.plannedTime,signal);
    if(!value){
      validateTime(flow.plannedTime,flow.notification);
      if(!validExecutionName(flow.taskName)||flow.notification&&!isNotificationPreference(flow.notification)||flow.plannedTime&&Date.parse(flow.plannedTime)<=Date.now())throw Error('请核对任务名称、时间和提醒。');
      value={scope:{...scope},input:hash,key:originalKey??crypto.randomUUID(),due:flow.plannedTime?new Date(flow.plannedTime).toISOString():null,
        name:{display_name:flow.taskName,operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID()},attempted:false,
        ...(flow.bapeBrowser?{bapeBrowser:flow.bapeBrowser}:{}),
        ...(couponBrowser?{couponBrowser}:{}),
        computerPending:Boolean(selection?.intent),notificationAttempted:false,
        ...(flow.notification?{notification:{preference:structuredClone(flow.notification),operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID()}}:{})};
      if(legacy&&JSON.stringify(readReviewSubmission(scope))!==JSON.stringify(legacy))throw Error('原提交已更新，请先核对任务记录。');
      save(value);
      if(selection)selection.confirmed.current=selection.intent?{...selection.intent,key:value.key}:undefined;
    }
    signal.throwIfAborted();
    let task:T;
    try{task=assertReviewTask(scope,await create(value.key)) as T;}
    catch(error){
      if(error instanceof BapeMappingNotCreated){
        signal.throwIfAborted();
        const key=storageKey(scope);
        if((!fresh&&!legacy)||!value.bapeBrowser||value.task_id||value.execution_id||value.attempted||localStorage.getItem(key)!==JSON.stringify(value))
          throw Error('原提交结果仍待核对，请保留原表和选择。');
        if(legacy)save(legacy);
        else localStorage.removeItem(key);
      }
      throw error;
    }
    value.task_id=task.task_id;save(value);
    const intent=selection?.confirmed.current;
    if(intent&&intent.key===value.key)intent.taskId=task.task_id;
    return task as T;
  });
}
// Only the mounted page that submitted this immediate verification can hold this snapshot.
export type InterruptedDispatch={journal:Journal; mapping:Record<string,unknown>; sha256:string};
export async function confirmReviewTask<T extends ReviewTask>(scope:ReviewScope,task:T,signal:AbortSignal,intent?:ComputerIntent,manualKey?:string,interrupted?:InterruptedDispatch):Promise<T>{
  return exclusive(scope,async()=>{
    let value=readReviewSubmission(scope);
    if(!value||value.task_id!==task.task_id)throw Error('没有此任务的待办设置，不能覆盖其他任务。');
    const path=interrupted?'bape/price-verifications/':'tasks/';
    let current=assertReviewTask(scope,await reviewRequest(path+encodeURIComponent(task.task_id),signal),task.task_id);
    if(interrupted){
      const {journal,mapping,sha256}=interrupted;
      const row=current as ReviewTask & {tool?:string;parameters?:{mapping?:Record<string,unknown>};
        bape_export_started?:boolean;capture_sha256?:string;result?:unknown;file_archive?:{inputs?:{files?:{sha256:string}[]}}};
      const actual=row.parameters?.mapping,files=row.file_archive?.inputs?.files;
      if(intent||manualKey||!value.bapeBrowser||value.due!==null||value.notification||value.computerPending||
        journal.attempted||value.execution_id||value.bapeStartAttempted||value.notificationAttempted||
        JSON.stringify(value)!==JSON.stringify({...journal,attempted:true})||
        JSON.stringify(readReviewSubmission(scope))!==JSON.stringify(value)||
        scope.shop_id!=='22'||row.tool!=='bape'||row.operation!=='price_review'||row.state!=='QUEUED'||
        !referenceId(row.execution_id)||row.execution_id!==task.execution_id||row.schedule_id||row.scheduled_for||
        row.bape_export_started||row.result||row.capture_sha256||row.execution_rejection||row.standard_sha256!==sha256||
        row.file_archive?.inputs?.state!=='VERIFIED'||files?.length!==1||files[0].sha256!==sha256||
        !actual||Object.keys(actual).length!==Object.keys(mapping).length||Object.keys(mapping).some(k=>actual[k]!==mapping[k]))
        throw Error('暂时无法核实原任务和执行设置。请核对原任务，勿重复提交。');
      signal.throwIfAborted();
    }
    if(value.bapeBrowser&&(intent||current.export_confirmed!==true||task.export_confirmed!==true))
      throw Error('原任务导出确认已变化，请核对原任务。');
    if(current.standard_sha256!==task.standard_sha256)throw Error('原任务标准已变化，请核对原任务。');
    const start=intent&&intent.key===value.key&&intent.taskId===task.task_id?intent:undefined;
    const finish=()=>{
      signal.throwIfAborted();
      const history=storageKey(scope)+':completed:'+task.task_id,raw=JSON.stringify(value);
      localStorage.setItem(history,raw);if(localStorage.getItem(history)!==raw)throw Error('无法保全原任务记录，请保留页面。');
      if(readReviewSubmission(scope)?.task_id===task.task_id)localStorage.removeItem(storageKey(scope));
      window.dispatchEvent(new Event(platformTasksChanged));return current as T;
    };
    if(value.couponBrowser){
      if(!isBrowserCoupon(scope,current.operation)||task.operation!=='coupon'||current.schedule_id||current.scheduled_for||
        start&&(start.computer.client!=='chrome'||browserKey(start.computer)!==value.couponBrowser))
        throw Error('本单与原优惠券浏览器确认不符，请核对原任务。');
      if(value.couponStartAttempted){
        if(!current.execution_id||current.execution_id!==value.execution_id)throw Error('原执行编号不符，请核对原任务。');
        if(await readCouponApproval(current,value.couponBrowser,signal)){
          if(start)start.registered=true;
          return finish();
        }
        if(!start)throw Error('未确认原浏览器授权，请保留原任务，勿改用其他电脑。');
      }
    }else if(start?.computer.client==='chrome')throw Error('原任务没有确认浏览器，不能变更执行方式。');
    if(value.computerPending&&!start&&manualKey!==value.key)
      throw Error('已保留原任务。请在原任务确认是否手动继续，不会自动登记电脑。');
    if(start)checkSelection(start);
    const bape=registeredReviewTool(scope.brand_id,scope.application_id)==='bape';
    // Older BAPE receipts identify the operation solely through the dedicated application.
    const operation=(row:ReviewTask)=>row.operation===undefined&&bape?'price_review':row.operation;
    if(start&&(!usesComputer(scope,start.operation)||operation(current)!==start.operation||operation(task)!==start.operation||
        start.computer.employee_id!==scope.employee_id))throw Error('原任务执行范围已变化，未登记自动执行。');
    if(!current.execution_id){
      if(interrupted)throw Error('原执行记录待核对，不会重复派发。');
      if(value.attempted&&!executionNotApplied(current,value.due))throw Error('原执行请求结果尚未确认，请继续核对原任务，不会重复执行。');
      validateTime(value.due,value.notification?.preference);
      signal.throwIfAborted();
      value={...value,attempted:true};save(value);
      current=assertReviewTask(scope,await reviewRequest('tasks/'+encodeURIComponent(task.task_id)+(value.due?'/schedule':'/dispatch'),signal,value.due?{due_at:value.due}:undefined,undefined,'POST'),task.task_id);
    }
    if(value.bapeBrowser&&current.export_confirmed!==true)throw Error('原任务导出确认尚未核实。');
    if(!current.execution_id||value.execution_id&&value.execution_id!==current.execution_id||value.due&&(!current.schedule_id||Date.parse(current.scheduled_for??'')!==Date.parse(value.due)))throw Error('原执行记录尚未核实，请继续核对原任务。');
    if(current.standard_sha256!==task.standard_sha256||task.execution_id&&task.execution_id!==current.execution_id||
        start?.executionId&&start.executionId!==current.execution_id)throw Error('执行编号或原表已变化，请核对原任务。');
    value.execution_id=current.execution_id;save(value);
    if(start)start.executionId=current.execution_id;
    await saveExecutionName(scope.employee_id,current.execution_id,value.name,signal);
    if(value.notification)try{
      const journal=value,pref=value.notification.preference;
      if(!isNotificationPreference(pref)||pref.kind!=='person')throw Error('飞书接收人设置无效，请核对原任务。');
      if(journal.notificationAttempted!==false){
        const receipt=await getOperation(scope.employee_id,value.notification.operationId,signal);
        if(receipt.operation_type!=='task-notification.create')throw Error('原提醒操作不匹配，请保留原任务。');
        if(receipt.state==='NOT_APPLIED')throw new ReviewNoticeCorrection('原提醒未生效，请重新确认设置。');
        if(receipt.state!=='COMMITTED')throw Error('提醒结果待确认，不能重复提交。');
      }else{
        const self=await coreRequest<{state:string;has_more:boolean;items:{recipient_id:string}[]}>('/me/task-notification-self?'+
          new URLSearchParams({brand_id:scope.brand_id,application_id:scope.application_id}),{signal});
        if(self?.state!=='AVAILABLE'||self.has_more!==false||!Array.isArray(self.items)||self.items.length!==1||self.items[0]?.recipient_id!==pref.recipient_id)
          throw new ReviewNoticeCorrection('本人飞书绑定未能核实，请重新确认通知设置。');
      }
      const saved=await saveTaskNotification(scope.employee_id,current.execution_id,value.notification,signal,()=>{
        if(journal.notificationAttempted!==false)throw Error('提醒结果待确认，请保留原任务并继续核对，勿重复提交。');
        validateTime(journal.due,pref);
        journal.notificationAttempted=true;save(journal);
      });
      if(!saved.enabled)throw Error('原任务通知已停用，请核对任务设置。');
    }catch(error){
      if(error instanceof TaskStepNotApplied||error instanceof ReviewNoticeCorrection)throw error;
      if(error instanceof ApiError){
        if(value.notificationAttempted===false)throw new ReviewNoticeCorrection('暂时无法核对飞书接收人，请重新确认设置。');
        const original=await getOperation(scope.employee_id,value.notification.operationId,signal).catch(()=>null);
        if(original?.state==='NOT_APPLIED'&&original.operation_type==='task-notification.create')
          throw new ReviewNoticeCorrection('接收人或提醒时间不再有效，请重新选择。');
        throw Error('飞书设置尚未核实，请在原任务核对通知。未确认前不会再次发送。');
      }
      throw error;
    }
    if(start&&!start.registered){
      const verified=assertReviewTask(scope,await reviewRequest('tasks/'+encodeURIComponent(task.task_id),signal),task.task_id);
      if(verified.execution_id!==start.executionId||verified.standard_sha256!==task.standard_sha256||operation(verified)!==start.operation||
        (value.due?(!verified.schedule_id||verified.schedule_id!==current.schedule_id||Date.parse(verified.scheduled_for??'')!==Date.parse(value.due)):
          Boolean(verified.schedule_id||verified.scheduled_for)))throw Error('原任务执行信息待核对，未登记自动执行。');
      if(!bape&&!value.couponBrowser){
        const devices=await onlineReviewComputers(scope.employee_id,signal);
        if(!devices.some(item=>item.pilot_auto===true&&item.binding_id===start.computer.binding_id&&
            item.resource_generation===start.computer.resource_generation&&item.resource_id===start.computer.resource_id&&
            (!value.due||Date.parse(item.expires_at)>Date.parse(value.due))))
          throw Error('任务已创建，原电脑已离线或不支持自动执行。请在原电脑打开员工机并确认已连接，再核对原任务。');
      }
      checkSelection(start);
      const pending=readReviewSubmission(scope);
      if(pending?.key!==value.key||pending.task_id!==task.task_id||pending.execution_id!==verified.execution_id||
          !['QUEUED','SCHEDULED'].includes(verified.state))throw Error('原执行状态已变化，请在任务详情核对，勿重复提交。');
      if(value.couponBrowser){
        const journal=value;
        if(verified.state!=='QUEUED')throw Error('本单暂时不能交给浏览器，请在原任务核对。');
        await approveCouponBrowser(verified,value.couponBrowser,signal,()=>{
          checkSelection(start);
          if(JSON.stringify(readReviewSubmission(scope))!==JSON.stringify(journal))throw Error('原任务已发生变化，请重新核对。');
          journal.couponStartAttempted=true;save(journal);
        });
        start.registered=true;
      }else if(bape){
        // A lost receipt is reconciled by reading the original execution in PilotReview.
        if(!value.bapeStartAttempted){
          value.bapeStartAttempted=true;save(value);
          try{
            await registerBapeStart(scope,start.computer,verified,AbortSignal.any([signal,AbortSignal.timeout(15000)]));
            start.registered=true;
          }catch{signal.throwIfAborted();}
        }
      }else{
        try{
          await registerConfirmedComputer(scope,start.computer,verified,signal);
          start.registered=true;
        }catch{
          throw Error('任务已创建，指定电脑登记待确认。请保持原电脑在线，点击“核对并继续原任务”，不要重新创建。');
        }
      }
    }
    return finish();
  });
}
export async function reviewSettingsConfirmed(scope:ReviewScope,task:ReviewTask,signal:AbortSignal){
  if(!task.execution_id)return false;
  if(readReviewSubmission(scope)?.task_id===task.task_id)return false;
  const name=await coreRequest<{execution_id:string;display_name:string;revision:number}>('/me/executions/'+encodeURIComponent(task.execution_id)+'/display-name',{signal});
  if(name.execution_id!==task.execution_id||!validExecutionName(name.display_name)||!Number.isSafeInteger(name.revision)||name.revision<1)return false;
  let notification;
  try{notification=await readTaskNotification(task.execution_id,signal);}catch(e){if(!(e instanceof ApiError)||e.status!==404||e.code!=='RESOURCE_NOT_FOUND')throw e;}
  const saved=readReviewSubmission(scope,task.task_id);
  if(saved&&(saved.execution_id!==task.execution_id||saved.task_id!==task.task_id))return false;
  if(saved?.notification&&(!notification||!sameReviewNotice(notification,saved.notification.preference)))return false;
  let named=false,notified=!notification,cursor:string|null=null;const seen=new Set<string>();
  for(let i=0;i<100;i++){
    const page=await listOperations(scope.employee_id,'recent',cursor,signal);
    for(const receipt of page.items){const ref=receipt.result_ref;
      if(receipt.state!=='COMMITTED'||receipt.acknowledgement_state!=='ACKNOWLEDGED'||!ref||ref.employee_id!==scope.employee_id||ref.brand_id!==scope.brand_id||ref.application_id!==scope.application_id||ref.module_id!=='P4')continue;
      if(receipt.operation_type==='execution.display-name.update'&&ref.type==='execution-display-name'&&ref.id===task.execution_id&&ref.revision===name.revision)named=true;
      if(notification&&confirmsReviewNotice(receipt,notification,task.execution_id))notified=true;
    }
    cursor=page.next_cursor;if(cursor===null)break;if(seen.has(cursor)||i===99)return false;seen.add(cursor);
  }
  return named&&notified&&!(await openOperations(scope.employee_id,signal)).some(receiptOccupiesGate);
}
// A fresh NOT_APPLIED receipt permits only the failed metadata step to obtain a new key.
export async function renewReviewSetting(scope:ReviewScope,taskId:string,step:'name'|'notification',signal:AbortSignal){
  return exclusive(scope,async()=>{
    const value=readReviewSubmission(scope),item=value?.[step];if(!value||value.task_id!==taskId||!item)throw Error('缺少原任务设置。');
    const receipt=await getOperation(scope.employee_id,item.operationId,signal);
    if(receipt.state!=='NOT_APPLIED'||receipt.operation_type!==(step==='name'?'execution.display-name.update':'task-notification.create'))throw Error('原操作尚未确认未生效，请继续核对。');
    if(step==='notification')throw new ReviewNoticeCorrection('请重新确认原任务的飞书设置。');
    const replacement={...value.name,operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID()};
    save({...value,name:replacement});
  });
}
export async function correctNotice(scope:ReviewScope,taskId:string,operation:string,choice:NotificationPreference|null,signal:AbortSignal){
  return exclusive(scope,async()=>{
    const active=readReviewSubmission(scope);
    if(!active?.notification||active.task_id!==taskId||active.notification.operationId!==operation)throw Error('原提醒记录已变化，请核对原任务。');
    if(active.notificationAttempted!==false){
      const receipt=await getOperation(scope.employee_id,operation,signal);
      if(receipt.state!=='NOT_APPLIED'||receipt.operation_type!=='task-notification.create')throw Error('原提醒结果待确认，不能修改。');
    }
    if(choice){
      if(!isNotificationPreference(choice)||!choice.include_result||choice.kind!=='person')throw Error('请核实接收人。');
      validateTime(active.due,choice);
    }
    signal.throwIfAborted();
    save({...active,notificationAttempted:false,notification:choice?{preference:choice,operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID()}:undefined});
  });
}

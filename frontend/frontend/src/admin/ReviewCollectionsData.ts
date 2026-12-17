import {ApiError,coreRequest} from '../api/core';
import {bioreApp,bioreBrand} from '../api/p4';
import {validRecovery,type Recovery,readReviewCollection,readReviewCollections,reviewApplication,type ReviewCollection,type ReviewSource,type ReviewException} from '../api/reviewCollections';
import type {ReviewAuditEvent,ReviewReceiptTrace,TraceSource} from '../api/reviewAuditTrace';
import {validProjection} from '../api/managementCoverage';
import {isRituals,ritualsApp} from '../workspace/rituals/task';
import {registeredReviewTool} from '../workspace/reviewEnrollment';

const path='/admin/review-collections';
const pilotApps=[
  ['p4-bape-price-verification','BAPE 商品复查'],['p4-rapido-review','Rapido 商品复查'],
  ['p4-columbia-review','Columbia 商品复查'],
] as const;
const configurableApps=[
  ['p4-aape-price-verification','AAPE 价格核验'],
  ['p4-nespresso-price-review','雀巢报名价格复查'],
] as const;
export const tracksIncomplete=(app:string)=>app===ritualsApp||app===bioreApp||configurableApps.some(([id])=>id===app);
export const tracksRecovery=(app:string)=>app===reviewApplication||app==='p4-bape-price-verification';
const activities=new Map([['e4df136a99874a164cf5910e8f8921c9','AF'],['ac21743329a6a4f80f7be4438c19c5ef','HCO']]);
export function reviewScope(brand:string,application?:string) {
  const activity=activities.get(brand);
  const app=activity ? [reviewApplication,activity+' 活动复查'] :
    isRituals(brand,ritualsApp) ? [ritualsApp,'Rituals 上新价格复查'] :
    brand===bioreBrand ? [bioreApp,'碧柔商品复查'] :
    pilotApps.find(([id])=>registeredReviewTool(brand,id)) ??
    configurableApps.find(([id])=>id===application && registeredReviewTool(brand,id));
  if (!app || (application && application!==app[0])) return;
  return {brand,application:app[0],label:app[1]};
}

export type Range={brand:string;application:string;actor:string;from:string;to:string;employee:string;state:string;exception:ReviewException|''};
type Outcome='PASS'|'FAIL'|'UNKNOWN';
export type Stats={source_state:'AVAILABLE'|'NO_DATA'|'PARTIAL';total:number;outcomes:Record<Outcome,number> & {INCOMPLETE?:number};
  technical_failure_count:number;business_difference_count:number;
  exception_count:number;result_count:number;collection_complete:number;collection_incomplete:number;collection_unknown:number;
  archive_verified:number;archive_pending:number;archive_unknown:number};
// 三品牌文件上传回执携带创建时间，未提供 AF/HCO 回执的员工确认状态。
type Upload=Pick<ReviewReceiptTrace,'operation_id'|'operation_type'|'state'> & {created_at:string};
type PilotTrace={coverage:'CONFIRMED_ONLINE_LINKS_ONLY';operation_receipts:TraceSource<Upload>;audit_events:TraceSource<ReviewAuditEvent>};
type Pilot={
  recovery?:Recovery;execution_id?:string;
  task_id:string;brand_id:string;application_id:string;employee_id:string;shop_id:string;state:string;operation:string;
  source_state:'AVAILABLE'|'UNKNOWN';binding_state:string;created_at:string|null;outcome:Outcome|'INCOMPLETE';
  collection:{state:string;recordCount:number|null;fileCount:number|null;coupon_shop_scope?:string;coupon_brand_scope?:string}|null;
  timing:{executionMs:number|null;deliveryMs:number|null};file_archive:{state:string}|null;trace?:PilotTrace;
};
export type Task=ReviewCollection|Pilot;
export const isActivity=(task:Task):task is ReviewCollection=>task.application_id===reviewApplication;
export type TaskPage={items:Task[];next_cursor:string|null;source_state?:ReviewSource};
const id=(v:unknown):v is string=>typeof v==='string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(v);
const count=(n:unknown)=>Number.isSafeInteger(n) && (n as number)>=0;
const invalid=()=>new ApiError(200,'INVALID_RESPONSE');
const time=(s:unknown)=>typeof s==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(s) && Number.isFinite(Date.parse(s));
const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});

function validateTrace(trace:PilotTrace) {
  function check<T>(part:TraceSource<T>,key:(item:T)=>string,valid:(item:T)=>boolean){
    if(!part || !['AVAILABLE','NOT_CONNECTED','UNAVAILABLE'].includes(part.source_state) ||
      !Array.isArray(part.items) || part.items.length>20 || typeof part.truncated!=='boolean' ||
      (part.truncated&&part.items.length!==20) || (part.source_state==='AVAILABLE')!==(part.items.length>0) ||
      !part.items.every(item=>item&&valid(item)) || new Set(part.items.map(key)).size!==part.items.length)throw invalid();
  }
  if(trace?.coverage!=='CONFIRMED_ONLINE_LINKS_ONLY')throw invalid();
  check(trace.operation_receipts,r=>r.operation_id,r=>typeof r.operation_id==='string' &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(r.operation_id)&&r.operation_type==='file.upload'&&
    ['PENDING','UNKNOWN','NOT_APPLIED','COMMITTED'].includes(r.state)&&time(r.created_at));
  check(trace.audit_events,e=>e.event_id,e=>id(e.event_id)&&id(e.action)&&
    ['success','failed','partial','cancelled'].includes(e.outcome)&&time(e.occurred_at));
}

function params(scope:Range) {
  const q=new URLSearchParams({brand_id:scope.brand,application_id:scope.application});
  if (scope.employee) q.set('employee_id',scope.employee);
  if (scope.state) q.set('state',scope.state);
  if (scope.exception) q.set('exception',scope.exception);
  if (scope.from && scope.to) {
    q.set('from',scope.from);q.set('to',scope.to);
    q.set('date_basis','task_created');
  }
  return q;
}

export async function summary(scope:Range,signal:AbortSignal) {
  const data=await coreRequest<Stats|{source_state:'NOT_CONNECTED'}|{source_state:'UNAVAILABLE'}>(path+'/summary?'+params(scope),{signal});
  if(scope.from&&!validProjection(data,'task_created'))throw invalid();
  if (data?.source_state==='NOT_CONNECTED'||data?.source_state==='UNAVAILABLE') return data;
  if (!data || !['AVAILABLE','NO_DATA','PARTIAL'].includes(data.source_state) || !data.outcomes) throw invalid();
  const {total,outcomes,collection_complete,collection_incomplete,collection_unknown,archive_verified,archive_pending,archive_unknown}=data;
  if(tracksIncomplete(scope.application)?!count(outcomes.INCOMPLETE):outcomes.INCOMPLETE!==undefined)throw invalid();
  const incomplete=outcomes.INCOMPLETE??0;
  if (![total,outcomes.PASS,outcomes.FAIL,outcomes.UNKNOWN,data.exception_count,data.result_count,data.technical_failure_count,data.business_difference_count,
    collection_complete,collection_incomplete,collection_unknown,archive_verified,archive_pending,archive_unknown]
    .every(n=>count(n)&&n<=total) || outcomes.PASS+outcomes.FAIL+outcomes.UNKNOWN+incomplete!==total ||
    collection_complete+collection_incomplete+collection_unknown!==total ||
    archive_verified+archive_pending+archive_unknown!==total || (data.source_state==='NO_DATA'&&total!==0) ||
    data.technical_failure_count>data.exception_count || data.business_difference_count>data.exception_count ||
    data.business_difference_count!==outcomes.FAIL || data.result_count<outcomes.PASS+outcomes.FAIL+incomplete ||
    scope.application===ritualsApp&&data.technical_failure_count<incomplete) throw invalid();
  return data;
}

function pilot(row:Pilot,scope:Range) {
  if(!row || (row.execution_id!==undefined&&!id(row.execution_id)) ||
     (row.recovery!==undefined&&!validRecovery(row.recovery)) || !id(row.task_id)||!id(row.employee_id)||row.brand_id!==scope.brand||row.application_id!==scope.application||
     (scope.employee && scope.employee!==row.employee_id)||(scope.state && scope.state!==row.state)||
     !['AVAILABLE','UNKNOWN'].includes(row.source_state)||
     !(['PASS','FAIL','UNKNOWN'].includes(row.outcome)||tracksIncomplete(scope.application)&&row.outcome==='INCOMPLETE')||
     !['BOUND','NOT_BOUND','REVOKED','CONFLICT'].includes(row.binding_state)||!id(row.state)||
     (row.outcome!=='UNKNOWN'&&(row.binding_state!=='BOUND'||row.source_state!=='AVAILABLE'))||
     (row.source_state==='AVAILABLE'&&(!id(row.shop_id)||!id(row.operation)))||
     (row.source_state==='UNKNOWN'&&(row.shop_id!==''||row.operation!==''))||
     (row.created_at!==null&&!time(row.created_at)) || !row.timing ||
     ![row.timing.executionMs,row.timing.deliveryMs].every(n=>n===null||count(n))||
     (row.collection!==null && (!id(row.collection?.state)||![row.collection.recordCount,row.collection.fileCount].every(n=>n===null||count(n))))||
     (row.file_archive!==null && !['VERIFIED','PENDING'].includes(row.file_archive?.state)))throw invalid();
  if(scope.from && scope.to) {
    const date=row.created_at && day.format(new Date(row.created_at));
    if(!date || date<scope.from || date>scope.to)throw invalid();
  }
  if(row.trace!==undefined)validateTrace(row.trace);
  return row;
}

const activityScope=(s:Range)=>({actorId:s.actor,brandId:s.brand,view:'admin' as const,employeeId:s.employee||undefined});
export async function list(scope:Range,cursor:string,signal:AbortSignal):Promise<TaskPage> {
  if(scope.application===reviewApplication) {
    const page=await readReviewCollections(activityScope(scope),{
      ...(scope.from&&scope.to?{from:scope.from,to:scope.to,date_basis:'task_created'}:{}),
      state:scope.state||undefined,exception:scope.exception||undefined,limit:20,cursor:cursor||undefined,
    },signal);
    if((scope.from&&!page.source_state)||(cursor&&page.next_cursor===cursor))throw invalid();
    return page;
  }
  const q=params(scope);q.set('limit','20');
  if(cursor)q.set('cursor',cursor);
  const page=await coreRequest<{items:Pilot[];source_state:ReviewSource;next_cursor:string|null}>(path+'?'+q,{signal});
  if(!page || (scope.from&&!validProjection(page,'task_created')) || !Array.isArray(page.items)||page.items.length>20 ||
     !['AVAILABLE','PARTIAL','NO_DATA','NOT_CONNECTED','UNAVAILABLE'].includes(page.source_state) ||
     (!['AVAILABLE','PARTIAL'].includes(page.source_state)&&(page.items.length||page.next_cursor!==null))||
     !(page.next_cursor===null || typeof page.next_cursor==='string' && page.next_cursor && page.next_cursor!==cursor))throw invalid();
  const items=page.items.map(row=>pilot(row,scope));
  if(new Set(items.map(item=>item.task_id)).size!==items.length)throw invalid();
  return {source_state:page.source_state,items,next_cursor:page.next_cursor};
}

export async function detail(scope:Range,row:Task,signal:AbortSignal):Promise<Task> {
  const data=isActivity(row)
    ? await readReviewCollection(activityScope({...scope,employee:''}),row.task_id,signal,scope.from?'task_created':undefined)
    : pilot(await coreRequest<Pilot>(path+'/'+encodeURIComponent(row.task_id)+'?'+
      new URLSearchParams({brand_id:scope.brand,application_id:scope.application}),{signal}),scope);
  if(data.task_id!==row.task_id || data.employee_id!==row.employee_id ||
     (row.shop_id!==undefined && data.shop_id!==row.shop_id) || (row.execution_id!==undefined&&data.execution_id!==row.execution_id) ||
     (isActivity(row)&&isActivity(data)&&(row.execution_id!==data.execution_id ||
       (row.task_created_at&&Date.parse(row.task_created_at)!==Date.parse(data.task_created_at??''))))) throw invalid();
  return data;
}

import {ApiError} from './core';

export type TraceSource<T>={source_state:'AVAILABLE'|'NOT_CONNECTED'|'UNAVAILABLE';items:T[];truncated:boolean};
export type ReviewReceiptTrace={operation_id:string;operation_type:string;state:'PENDING'|'UNKNOWN'|'COMMITTED'|'NOT_APPLIED';acknowledgement_state:'ACKNOWLEDGED'|'UNACKNOWLEDGED'};
export type ReviewAuditEvent={event_id:string;action:string;occurred_at:string;outcome:'success'|'failed'|'cancelled'|'partial'};
export type ReviewAuditTrace={coverage:'CONFIRMED_ONLINE_LINKS_ONLY';operation_receipts:TraceSource<ReviewReceiptTrace>;audit_events:TraceSource<ReviewAuditEvent>};
const object=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const only=(v:Record<string,unknown>,keys:string[])=>Object.keys(v).every(k=>keys.includes(k));
const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const code=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(v);
const invalid=()=>new ApiError(200,'INVALID_RESPONSE');

export function readReviewAuditTrace(value:unknown,isTimestamp:(v:unknown)=>boolean):ReviewAuditTrace {
  if(!object(value)||!only(value,['coverage','operation_receipts','audit_events'])||value.coverage!=='CONFIRMED_ONLINE_LINKS_ONLY')throw invalid();
  function source<T>(raw:unknown,parse:(v:unknown)=>T,key:(v:T)=>string):TraceSource<T>{
    if(!object(raw)||!only(raw,['source_state','items','truncated'])||!['AVAILABLE','NOT_CONNECTED','UNAVAILABLE'].includes(raw.source_state as string)||
      !Array.isArray(raw.items)||raw.items.length>20||typeof raw.truncated!=='boolean'||
      raw.source_state!=='AVAILABLE'&&(raw.items.length!==0||raw.truncated)||raw.source_state==='AVAILABLE'&&raw.items.length===0||raw.truncated&&raw.items.length!==20)throw invalid();
    const items=raw.items.map(parse);if(new Set(items.map(key)).size!==items.length)throw invalid();
    return {source_state:raw.source_state as TraceSource<T>['source_state'],items,truncated:raw.truncated};
  }
  const operation_receipts=source<ReviewReceiptTrace>(value.operation_receipts,v=>{
    if(!object(v)||!only(v,['operation_id','operation_type','state','acknowledgement_state'])||typeof v.operation_id!=='string'||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v.operation_id)||!code(v.operation_type)||
      !['PENDING','UNKNOWN','COMMITTED','NOT_APPLIED'].includes(v.state as string)||!['ACKNOWLEDGED','UNACKNOWLEDGED'].includes(v.acknowledgement_state as string))throw invalid();
    return {operation_id:v.operation_id,operation_type:v.operation_type,state:v.state as ReviewReceiptTrace['state'],acknowledgement_state:v.acknowledgement_state as ReviewReceiptTrace['acknowledgement_state']};
  },v=>v.operation_id);
  const audit_events=source<ReviewAuditEvent>(value.audit_events,v=>{
    if(!object(v)||!only(v,['event_id','action','occurred_at','outcome'])||!id(v.event_id)||!code(v.action)||!isTimestamp(v.occurred_at)||
      !['success','failed','cancelled','partial'].includes(v.outcome as string))throw invalid();
    return {event_id:v.event_id,action:v.action,occurred_at:v.occurred_at as string,outcome:v.outcome as ReviewAuditEvent['outcome']};
  },v=>v.event_id);
  return {coverage:'CONFIRMED_ONLINE_LINKS_ONLY',operation_receipts,audit_events};
}

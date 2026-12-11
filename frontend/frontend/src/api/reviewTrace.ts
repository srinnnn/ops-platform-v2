import {ApiError} from './core';
import {normalizeAnfParameters,type AnfParameters} from './anfReview';

type Missing={source_state:'NOT_CONNECTED'|'UNAVAILABLE'};
export type ReviewInput=Missing|{source_state:'AVAILABLE';schema_version:1;rule_version:'af-hco-review-rules-v1';standard_sha256:string;parameters:AnfParameters};
export type ReviewExecutionSource=Missing|{source_state:'AVAILABLE';resource_id:string;resource_kind:'EMPLOYEE_AGENT';worker_protocol_version:string;version_source:'CURRENT_CORE_RESOURCE';observed_at?:string};
const object=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const fail=()=>new ApiError(200,'INVALID_RESPONSE');
const keys=(value:Record<string,unknown>,allowed:string[])=>Object.keys(value).every(k=>allowed.includes(k));
function missing(value:unknown):Missing|undefined {
  if(value===undefined)return {source_state:'NOT_CONNECTED'};
  if(object(value)&&['NOT_CONNECTED','UNAVAILABLE'].includes(value.source_state as string)&&keys(value,['source_state']))return {source_state:value.source_state as Missing['source_state']};
}
export function readReviewInput(value:unknown,standard:unknown):ReviewInput {
  const absent=missing(value);if(absent)return absent;
  if(!object(value)||!keys(value,['source_state','schema_version','rule_version','standard_sha256','parameters'])||value.source_state!=='AVAILABLE'||
    value.schema_version!==1||value.rule_version!=='af-hco-review-rules-v1'||typeof standard!=='string'||!/^[a-f0-9]{64}$/.test(standard)||value.standard_sha256!==standard||
    new TextEncoder().encode(JSON.stringify(value)).length>16*1024)throw fail();
  try{normalizeAnfParameters(value.parameters as AnfParameters);}catch{throw fail();}
  return {source_state:'AVAILABLE',schema_version:1,rule_version:'af-hco-review-rules-v1',standard_sha256:standard,parameters:structuredClone(value.parameters as AnfParameters)};
}
export function readReviewExecutionSource(value:unknown,isTimestamp:(v:unknown)=>boolean):ReviewExecutionSource {
  const absent=missing(value);if(absent)return absent;
  if(!object(value)||!keys(value,['source_state','resource_id','resource_kind','worker_protocol_version','version_source','observed_at'])||value.source_state!=='AVAILABLE'||
    typeof value.resource_id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(value.resource_id)||value.resource_kind!=='EMPLOYEE_AGENT'||
    typeof value.worker_protocol_version!=='string'||!/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(value.worker_protocol_version)||value.version_source!=='CURRENT_CORE_RESOURCE'||
    value.observed_at!==undefined&&!isTimestamp(value.observed_at))throw fail();
  return {source_state:'AVAILABLE',resource_id:value.resource_id,resource_kind:'EMPLOYEE_AGENT',worker_protocol_version:value.worker_protocol_version,version_source:'CURRENT_CORE_RESOURCE',
    ...(value.observed_at===undefined?{}:{observed_at:value.observed_at as string})};
}

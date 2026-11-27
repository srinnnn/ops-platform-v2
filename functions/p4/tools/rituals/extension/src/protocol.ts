import {validStep} from './collection_progress';
export type NativeReply<T = unknown> = {id?: string; ok: true; result: T} | {id?: string; ok: false; error: string};
export type Region = {document_sha256: string; page: number; bbox: [number, number, number, number]; text: string; method: 'text'|'manual'};
export type Candidate = {candidate_id: string; code: string; name_hint: string; suggested_name?:string;suggested_specification?:string;suggested_price_minor: number|null; relation: string; reasons: string[]; regions: Region[]};
export type PageCandidates = {document_sha256: string; page: number; page_count: number; review: {reasons: string[]}; warnings: string[]; candidates: Candidate[]};
export type ReviewRow = {code: string; name: string; specification: string; price_minor: number; currency: 'CNY'; price_field: 'base_sale_price'; channels: ('mini_program'|'wechat_shop')[]; source_regions: Region[]; confirmation_note: string};
export type Snapshot = {channel: 'mini_program'|'wechat_shop'; shop_id: string; product_id: string; stage: 'form'|'draft'|'review'|'live'; page_url: string; adapter_version: string; platform_revision: string|null; complete: boolean; page_supported: boolean; declared_sku_count: number|null; skus: {sku_id: string; sku_code: string; specification: string; price_minor: number|null}[]; limitations: string[]};

export type AuditContext=Record<string,unknown>;
let auditContext:AuditContext={session_id:crypto.randomUUID()};
export function setAuditContext(context:AuditContext){auditContext={...context};}
export function getAuditContext(){return {...auditContext};}

export async function native<T>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
  let reply:NativeReply<T>;
  try{reply=await chrome.runtime.sendMessage({type:'RITUALS_NATIVE_REQUEST',op,payload,
    context:{...auditContext,client_at:Date.now(),...(payload.audit_context as AuditContext||{})}}) as NativeReply<T>;}
  catch{throw new Error('本地组件不可用：请检查安装与插件 ID。');}
  if(!reply||typeof reply!=='object')throw new Error('本地组件未返回完成回执');
  if(!reply.ok)throw new Error(reply.error||'本地组件拒绝了操作');
  return reply.result;
}

export function decimalFen(value: string): number|null {
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value.trim())) return null;
  const [whole, fraction=''] = value.trim().split('.');
  const amount = Number(whole)*100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(amount) && amount <= 1e12 ? amount : null;
}

export async function captureCurrent(expectedCodes:string[]=[]): Promise<Snapshot> {
  const reply=await chrome.runtime.sendMessage({type:'RITUALS_CAPTURE_CURRENT',expectedCodes}) as NativeReply<Snapshot>;
  if(!reply||!reply.ok)throw new Error(reply?.error||'请先打开小程序或微信小店商品页面');
  return reply.result;
}

export async function captureBoth(codes:string[],onProgress?:(value:import('./collection_progress').CollectionProgress)=>void):Promise<import('./catalogue').Catalogue[]> {
  const requestId=crypto.randomUUID();
  const listener=(message:any,sender:chrome.runtime.MessageSender)=>{
    if(sender.id===chrome.runtime.id&&message?.type==='RITUALS_COLLECTION_PROGRESS'&&message.requestId===requestId&&
      ['mini_program','wechat_shop'].includes(message.progress?.channel)&&validStep(message.progress))
      onProgress?.(message.progress);
  };
  if(onProgress)chrome.runtime.onMessage.addListener(listener);
  try{
  const reply=await chrome.runtime.sendMessage({type:'RITUALS_COLLECT_BOTH',codes,requestId}) as NativeReply<import('./catalogue').Catalogue[]>;
  if(!reply)throw new Error('双渠道采集没有返回有效结果');
  if(!reply.ok)throw new Error(reply.error);
  if(!Array.isArray(reply.result))throw new Error('双渠道采集没有返回有效结果');
  return reply.result;
  }finally{if(onProgress)chrome.runtime.onMessage.removeListener(listener);}
}

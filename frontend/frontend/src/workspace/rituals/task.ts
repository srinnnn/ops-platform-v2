import {ApiError} from '../../api/core';
import {csrfValue} from '../../api/http.js';

export const ritualsApp='rituals-price-audit';
export const isRituals=(brand:string,app:string)=>brand==='6fda585d42e1e842fcdc26a34888c3be' && app===ritualsApp;
export const taskId=/^[a-f0-9]{32}$/, digest=/^[a-f0-9]{64}$/;
export const channelNames={mini_program:'小程序',wechat_shop:'微信小店'};
export const outcomes={PASS:'一致',FAIL:'价格不一致',INCOMPLETE:'待核对',NOT_LIVE:'未上架'};
export const stages:Record<string,string>={
  AWAITING_ORIGINAL:'正在保存原件', PREPARED:'标准已确认', QUEUED:'等待员工端领取', CLAIMED:'员工端已领取',
  RUNNING:'正在采集商品价格', WAITING_FOR_USER:'等待操作', AUTH_EXPIRED:'等待登录', UPLOAD_PENDING:'正在回传价格',
  VALIDATING:'正在核价', COMPLETED:'核价已完成', INCOMPLETE:'仍有商品待核对', FAILED:'执行失败',
  CANCELLED:'任务已取消', CANCEL_REQUESTED:'正在停止', BLOCKED:'执行受阻', EXPIRED:'任务已过期',
  ARCHIVE_PENDING:'正在确认归档', UNKNOWN:'结果待确认'
};
export type Item={sku_id:string;specification?:string;price_minor:number|null;difference_minor:number|null;status:keyof typeof outcomes;product_id:string};
type Channel={status:keyof typeof outcomes;matches:Item[];reasons:string[]};
export type Row={code:string;name:string;price_minor:number;status:keyof typeof outcomes;channels:Partial<Record<keyof typeof channelNames,Channel>>};
export type Task={
  task_id:string;tool:string;operation:string;brand_id:string;employee_id:string;application_id:string;shop_id:string;standard_sha256:string;
  state:string;execution_id?:string;execution_state?:string;dispatch_issued_at?:string;execution_rejection?:{outcome:string};
  pdf_confirmation_sha256?:string;collection_issued_at?:number;batch_id?:string;created_at?:string;review_outcome?:string;
  file_archive?:{state?:string;inputs?:{state?:string};output?:{state?:string;files?:{file_id:string;name:string;sha256:string}[]}};
  parameters?:{rows?:{code:string;price_minor:number;specification:string;channels:string[]}[];
    pdf_confirmation?:{batch_id:string;manifest?:{selected_pages?:Record<string,number[]>}}};
  result?:{status:keyof typeof outcomes;rows:Row[]}
};
export type Scope={employee:string;brandId:string};
export type Binding={id:string;shop?:string;pin?:string;execution?:string};
export const scoped=(row:Task,s:Scope)=>row && taskId.test(row.task_id) && row.employee_id===s.employee &&
  row.brand_id===s.brandId && isRituals(row.brand_id,row.application_id) && row.tool==='rituals' && row.operation==='price' &&
  row.shop_id==='sit-rituals-review' && digest.test(row.standard_sha256);
export const canStart=(t:Task)=>t.state==='PREPARED' && !!t.collection_issued_at && digest.test(t.pdf_confirmation_sha256??'') &&
  t.file_archive?.inputs?.state==='VERIFIED' && !t.execution_id && !t.result &&
  (!t.dispatch_issued_at||t.execution_rejection?.outcome==='NOT_APPLIED');
export const phase=(t:Task)=>t.state==='UNKNOWN'||t.result?t.state:t.execution_state||t.state;
export const terminal=(t:Task)=>!!t.result||['FAILED','CANCELLED','BLOCKED','EXPIRED'].includes(phase(t));
export function checkDetail(t:Task,s:Scope,b:Binding){
  if(!scoped(t,s)||t.task_id!==b.id||(b.shop&&t.shop_id!==b.shop)||(b.pin&&t.standard_sha256!==b.pin)||
     (b.execution&&t.execution_id!==b.execution)) throw Error('核价记录与本次任务、店铺或标准不符，请返回原任务核对。');
  if(!t.result)return;
  const rows=t.result.rows, standards=t.parameters?.rows;
  const byCode=new Map(standards?.map(r=>[r.code,r]));
  if(!t.execution_id||t.execution_state!=='EXECUTION_COMPLETED'||t.file_archive?.inputs?.state!=='VERIFIED'||
    t.file_archive?.output?.state!=='VERIFIED'||t.file_archive?.state!=='VERIFIED'||!['COMPLETED','INCOMPLETE'].includes(t.state)||
    !['PASS','FAIL','INCOMPLETE'].includes(t.result.status)||!Array.isArray(rows)||!rows.length||
    rows.length!==standards?.length||byCode.size!==rows.length||new Set(rows.map(r=>r.code)).size!==rows.length||
    !rows.every(row=>{
      const std=byCode.get(row.code);
      return std && row.name && Number.isSafeInteger(row.price_minor)&&row.price_minor===std.price_minor &&
        Object.hasOwn(outcomes,row.status)&&row.channels && std.channels.length>0 &&
        Object.keys(row.channels).length===std.channels.length&&Object.entries(row.channels).every(([key,ch])=>
          Object.hasOwn(channelNames,key)&&std.channels.includes(key)&&ch&&Object.hasOwn(outcomes,ch.status)&&
          Array.isArray(ch.reasons)&&Array.isArray(ch.matches)&&ch.matches.every(m=>
            m && typeof m.sku_id==='string'&&(m.specification==null||typeof m.specification==='string')&&Object.hasOwn(outcomes,m.status)&&
            [m.price_minor,m.difference_minor].every(n=>n===null||Number.isSafeInteger(n))));
    })) throw Error('核价明细或归档尚未核实，请重新读取原任务。');
}
const messages:Record<string,string>={
  RITUALS_PDF_FORMAT_INVALID:'请选择有效的 PDF 文件。',RITUALS_PDF_PROCESSOR_BUSY:'PDF 处理繁忙，请稍后重试。',
  RITUALS_PDF_READER_UNAVAILABLE:'暂时无法读取 PDF，请保留原文件并稍后重试。',
  INVALID_PAGE_RANGE:'页码格式无效，请输入如 1-3,5 的页码。',PAGE_OUT_OF_RANGE:'所选页码超出了原文页数。',
  RITUALS_PDF_PAGE_NOT_CONFIRMED:'该页未纳入本次核价。',SOURCE_REGION_NOT_IN_DOCUMENT:'原文与确认行不符，请重新查看原文。',
  IMAGE_PAGE_REVIEW_NOTE_REQUIRED:'图片页需要填写人工核对结论。',CANDIDATE_COVERAGE_NOT_CONFIRMED:'请核对所有款号或说明排除原因。',
  ORIGINAL_RECEIPT_REQUIRED:'原件还未保存完成，请在当前任务核实进度。'
};
export async function request(path:string,signal:AbortSignal,body?:BodyInit,key?:string,method=body?'POST':'GET',media='application/json'){
  const headers=new Headers();
  if(method==='POST'){
    const csrf=csrfValue();
    if(!csrf)throw new ApiError(403,'CSRF_FAILED');
    headers.set('X-CSRF-Token',csrf);
    if(media)headers.set('Content-Type',media);
    if(key)headers.set('Idempotency-Key',key);
  }
  const timeout=AbortSignal.timeout(path.startsWith('rituals/pdf-')?85000:10000);
  const response=await fetch('/api/p4/v1/'+path,{method,body,headers,signal:AbortSignal.any([signal,timeout]),
    cache:'no-store',redirect:'error',credentials:'same-origin'});
  if(response.status===401){if(!signal.aborted)window.dispatchEvent(new CustomEvent('portal-auth-expired'));throw new ApiError(401,'UNAUTHENTICATED');}
  if(response.status===403)throw new ApiError(403,'PERMISSION_DENIED');
  if(!response.ok){
    const failure=await response.json().catch(()=>null);
    const code=typeof failure?.detail==='string'?failure.detail:'';
    throw Error(Object.hasOwn(messages,code)?messages[code]:response.status===413?'文件过大，请缩小文件后重试。':
      response.status===422?'资料未通过校验，请检查文件、页码和核价范围。':response.status===404?'未找到可用的核价任务，请核对店铺及访问权限。':'操作结果待确认，请核对原任务。');
  }
  return response.json();
}
export const messageOf=(e:unknown)=>e instanceof ApiError?'当前登录或访问权限已变化，请重新登录后核对。':
  e instanceof TypeError||e instanceof DOMException||e instanceof SyntaxError?'连接中断，请核对当前任务的处理进度。':
  e instanceof Error?e.message:'未能读取任务，请重试。';

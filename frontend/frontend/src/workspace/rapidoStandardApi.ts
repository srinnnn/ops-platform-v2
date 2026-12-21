import {csrfValue} from '../api/http.js';
import type {Promotion} from './rapidoPromotionApi';
import {localTime} from './rapidoVersions';

export type StandardMode='LOCAL'|'SAMPLE';
export type StandardRecord=Omit<Promotion,'codes'> & {
  state:'PREVIEW'|'CONFIRMED';version:number;standard_sha256:string;confirmed_at:string|null;
  code_count:number;exclusion:'UNKNOWN'|'NONE'|'LIST';excluded_count:number;
};
export type Comparison={
  record:StandardRecord;
  differences:{field:string;expected:string;actual:string}[];
  missing_codes:string[];extra_codes:string[];excluded_selected:string[];issues:string[];
};

const nonempty=(s:unknown)=>typeof s==='string' && !!s.trim();
const count=(n:number)=>Number.isSafeInteger(n)&&n>=0;
const iso=(s:string)=>typeof s==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+0[08]:00)$/.test(s)
  && Number.isFinite(Date.parse(s)) && new Date(s.slice(0,19)+'Z').toISOString().slice(0,19)===s.slice(0,19);

export function validTiers({kind,tiers}:Pick<Promotion,'kind'|'tiers'>) {
  if(!Array.isArray(tiers) || !tiers.length || !['AMOUNT_OFF','QUANTITY_DISCOUNT'].includes(kind))return false;
  const amount=/^\d{1,12}(?:\.\d{1,2})?$/;
  return tiers.every((tier,i)=>{
    if(typeof tier?.threshold!=='string' || typeof tier.value!=='string')return false;
    const threshold=Number(tier.threshold),value=Number(tier.value);
    if(!Number.isFinite(threshold) || threshold<=(i===0?0:Number(tiers[i-1].threshold)) || !(value>0))return false;
    return kind==='AMOUNT_OFF'
      ? amount.test(tier.threshold) && amount.test(tier.value) && value<=threshold
      : /^\d+$/.test(tier.threshold) && /^\d+(?:\.\d+)?$/.test(tier.value) && value<=10;
  });
}

function validRecord(r:StandardRecord,state:StandardRecord['state']) {
  return r?.state===state && nonempty(r.name) && Number.isSafeInteger(r.version) && r.version>0 &&
    typeof r.standard_sha256==='string' && /^[a-f0-9]{64}$/.test(r.standard_sha256) &&
    (state==='PREVIEW' ? r.confirmed_at===null : r.confirmed_at!==null && iso(r.confirmed_at)) &&
    iso(r.starts_at) && iso(r.ends_at) && Date.parse(r.starts_at)<Date.parse(r.ends_at) && validTiers(r) &&
    count(r.code_count) && (r.scope==='ALL' ? !r.code_count : r.scope==='SELECTED' && r.code_count>0) &&
    count(r.excluded_count) && (r.exclusion==='LIST' ? r.excluded_count>0 :
      (r.exclusion==='NONE'||r.exclusion==='UNKNOWN') && !r.excluded_count);
}

export function validComparison(c:Comparison,observation:Pick<Promotion,'name'|'kind'|'scope'> & {selected_count:number|null}) {
  const record=c?.record;
  if(!validRecord(record,'CONFIRMED') || record.name!==observation.name || record.kind!==observation.kind ||
      !Array.isArray(c.differences) || !c.differences.every(d=>nonempty(d?.field)&&nonempty(d.expected)&&nonempty(d.actual)) ||
      !Array.isArray(c.issues) || !c.issues.every(nonempty)) return false;
  const {missing_codes:missing,extra_codes:extra,excluded_selected:excluded}=c;
  if(observation.selected_count===null)return [missing,extra,excluded].every(list=>Array.isArray(list)&&!list.length);
  if(![missing,extra,excluded].every(rows=>Array.isArray(rows) && rows.every(nonempty) &&
      new Set(rows).size===rows.length) || missing.length>record.code_count || extra.length>observation.selected_count ||
      excluded.length>record.excluded_count || excluded.length>observation.selected_count)return false;
  if(record.scope!=='SELECTED'||observation.scope!=='SELECTED')return !missing.length&&!extra.length;
  const extraSet=new Set(extra);
  return record.code_count-missing.length===observation.selected_count-extra.length &&
    missing.every(code=>!extraSet.has(code)) && excluded.every(code=>extraSet.has(code));
}

export const describeTiers=({tiers,kind}:Pick<Promotion,'kind'|'tiers'>)=>tiers.map(t=>kind==='AMOUNT_OFF'
  ? '满 '+t.threshold+' 元减 '+t.value+' 元' : '满 '+t.threshold+' 件打 '+t.value+' 折').join('，');
export const describeScope=(r:StandardRecord)=>r.scope==='ALL'?'全部商品':'指定 '+r.code_count.toLocaleString('zh-CN')+' 个货号';
export const describeExclusion=(r:StandardRecord)=>r.exclusion==='LIST'?'排除 '+r.excluded_count.toLocaleString('zh-CN')+' 个货号'
  : r.exclusion==='NONE'?'无排除':'排除范围未确认';
export const describePeriod=(r:StandardRecord)=>localTime(r.starts_at)+' 至 '+localTime(r.ends_at)+'（北京时间）';

export class StandardError extends Error {
  constructor(message:string,readonly status:number){super(message);}
}

type Request={action:'current'}|{action:'preview';file:File}|{action:'confirm';record:StandardRecord};
export async function standardRequest(mode:StandardMode,req:Request,parent:AbortSignal):Promise<StandardRecord|null>{
  const csrf=csrfValue();
  if(!csrf)throw new StandardError('登录状态已失效，请重新登录。',401);
  const controller=new AbortController();
  const abort=()=>controller.abort();
  parent.addEventListener('abort',abort,{once:true});
  const timer=window.setTimeout(abort,9500);
  try{
    const response=await fetch('/api/p3/v1/rapido/standard/'+req.action,{
      method:'POST',mode:'same-origin',credentials:'same-origin',cache:'no-store',redirect:'error',signal:controller.signal,
      headers:{'Content-Type':req.action==='preview'?'application/octet-stream':'application/json','X-CSRF-Token':csrf},
      body:req.action==='preview'?req.file:req.action==='confirm'?JSON.stringify({
        version:req.record.version,standard_sha256:req.record.standard_sha256,
      }):'{}',
    });
    const {status}=response;
    if(status===401&&!parent.aborted)window.dispatchEvent(new CustomEvent('portal-auth-expired'));
    if(status===403&&req.action==='confirm')
      throw new StandardError('确认结果待核实，请检查品牌权限并核对当前版本，暂勿重复提交。',status);
    if(status===401||status===403)throw new StandardError('当前账号无法使用标准文件，请核对登录状态和品牌权限。',status);
    if(status===409)throw new StandardError('复查标准已变化，请重新核对当前版本并选择文件。',status);
    const result=await response.json().catch(()=>null);
    if(status===422 && nonempty(result?.error?.message))throw new StandardError(result.error.message,status);
    if(status!==200 || result?.mode!==mode || (result.record===null ? req.action!=='current' :
        !validRecord(result.record,req.action==='preview'?'PREVIEW':'CONFIRMED'))){
      throw new StandardError('未取得有效的标准文件回执，请重新核对当前版本。',status);
    }
    return result.record;
  }finally{
    clearTimeout(timer);
    parent.removeEventListener('abort',abort);
  }
}

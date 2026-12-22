import {csrfValue} from '../api/http.js';
import {accessStatus,collect,platformRequest,readerHelp,StandardError} from './rapidoPlatform';
export {StandardError} from './rapidoPlatform';
import type {Promotion} from './rapidoPromotionApi';
import {localTime} from './rapidoVersions';

export type StandardMode='LOCAL'|'SAMPLE'|'PLATFORM';
export type Coverage='RAPIDO'|'RAPIDO_BEANPOLE'|'UNCONFIRMED';
export type Activity=Pick<Promotion,'name'|'kind'|'starts_at'|'ends_at'> & {rule_id:string;coverage:Coverage;history_only?:true};
export type StandardRecord=Omit<Promotion,'codes'> & {
  rule_id?:string;coverage?:Coverage;confirmed_by?:string;
  state:'PREVIEW'|'CONFIRMED';version:number;standard_sha256:string;confirmed_at:string|null;
  code_count:number;exclusion:'UNKNOWN'|'NONE'|'LIST';excluded_count:number;
};
export type Comparison={
  record:StandardRecord;
  exclusion_check?:string;brand_check?:string;
  differences:{field:string;expected:string;actual:string}[];
  missing_codes:string[];extra_codes:string[];excluded_selected:string[];issues:string[];
};

const nonempty=(s:unknown)=>typeof s==='string' && !!s.trim();
const count=(n:number)=>Number.isSafeInteger(n)&&n>=0;
const iso=(s:string)=>typeof s==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+0[08]:00)$/.test(s)
  && Number.isFinite(Date.parse(s)) && new Date(s.slice(0,19)+'Z').toISOString().slice(0,19)===s.slice(0,19);

export const validUTC=(time:string)=>iso(time) && !time.endsWith('+08:00');
export function validActivity(r:Activity){
  const beijing=(s:string)=>typeof s==='string' && s.length===19 && s[10]===' ' && validUTC(s.replace(' ','T')+'Z');
  return typeof r?.rule_id==='string' && /^[1-9]\d*$/.test(r.rule_id) && nonempty(r.name) &&
    (r.kind==='AMOUNT_OFF'||r.kind==='QUANTITY_DISCOUNT') && beijing(r.starts_at) && beijing(r.ends_at) &&
    r.starts_at<r.ends_at && ['RAPIDO','RAPIDO_BEANPOLE','UNCONFIRMED'].includes(r.coverage);
}

export const describeCoverage=(coverage:Coverage)=>coverage==='RAPIDO_BEANPOLE'?'RAPIDO 与 BEANPOLE 共用'
  :coverage==='RAPIDO'?'仅 RAPIDO':'应参加品牌待核实';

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

export function validRecord(r:StandardRecord,state:StandardRecord['state'],activity?:Activity) {
  return r?.state===state && nonempty(r.name) && Number.isSafeInteger(r.version) && r.version>0 &&
    (activity ? (r.rule_id===activity.rule_id && r.name===activity.name && r.kind===activity.kind &&
      (r.coverage==='RAPIDO'||r.coverage==='RAPIDO_BEANPOLE') &&
      (activity.coverage==='UNCONFIRMED'||r.coverage===activity.coverage)) : r.rule_id===undefined&&r.coverage===undefined) &&
    typeof r.standard_sha256==='string' && /^[a-f0-9]{64}$/.test(r.standard_sha256) &&
    (state==='PREVIEW' ? r.confirmed_at===null : r.confirmed_at!==null && iso(r.confirmed_at)) &&
    iso(r.starts_at) && iso(r.ends_at) && Date.parse(r.starts_at)<Date.parse(r.ends_at) && validTiers(r) &&
    count(r.code_count) && (r.scope==='ALL' ? !r.code_count : r.scope==='SELECTED' && r.code_count>0) &&
    count(r.excluded_count) && (r.exclusion==='LIST' ? r.excluded_count>0 :
      (r.exclusion==='NONE'||r.exclusion==='UNKNOWN') && !r.excluded_count);
}

export function validComparison(c:Comparison,observation:Activity & Pick<Promotion,'scope'> & {selected_count:number|null},activity?:Activity) {
  const record=c?.record;
  if(!validRecord(record,'CONFIRMED',activity) || record.name!==observation.name || record.kind!==observation.kind ||
      (activity ? record.coverage!==observation.coverage || !nonempty(c.exclusion_check) || !nonempty(c.brand_check)
        : c.exclusion_check!==undefined||c.brand_check!==undefined) ||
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

export const liveTimeout=150000;
export const recovery=(mode:StandardMode)=>mode==='PLATFORM'?readerHelp:mode==='LOCAL'
  ? '请确认 Ego 中的商家常规促销列表页已打开且已登录，再重试。'
  : '请确认本地演练服务已启动，再重试。';

export async function readActivities(module:'P3'|'P4',mode:StandardMode,signal:AbortSignal,employee?:string,stored=false,progress?:(status:string)=>void):Promise<Activity[]>{
  const csrf=csrfValue();
  if(!csrf)throw new StandardError('登录状态已失效，请重新登录。',401);
  const path=module==='P3'?'/api/p3/v1/rapido/standard/activities':'/api/p4/v1/rapido/activities';
  const response=mode==='PLATFORM'
    ? stored ? await platformRequest(path,signal,employee??'',undefined,{stored:true}) : await collect(path,employee??'',signal,undefined,progress)
    : await fetch(path,{
    method:'POST',mode:'same-origin',credentials:'same-origin',cache:'no-store',redirect:'error',signal,
    headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:'{}',
  });
  if(response.status===401&&!signal.aborted)window.dispatchEvent(new CustomEvent('portal-auth-expired'));
  if([401,403].includes(response.status))throw new StandardError('无法查看活动场次，请核对登录状态和品牌权限。',response.status);
  const data=response.status===200?await response.json():null;
  const rows:Activity[]=data?.activities;
  if(data?.mode!==mode || !Array.isArray(rows) || !rows.every(row=>validActivity(row)&&(row.history_only===undefined||mode==='PLATFORM'&&row.history_only===true)) ||
      new Set(rows.map(row=>row.rule_id)).size!==rows.length)throw new Error();
  return rows;
}

export type ManualInput={standard:Promotion;coverage:Exclude<Coverage,'UNCONFIRMED'>;exclusion:StandardRecord['exclusion'];excluded_codes:string[]};
type Request={action:'manual';input:ManualInput}|{action:'current'}|{action:'preview';file:File}|{action:'confirm';record:StandardRecord};
export async function standardRequest(mode:StandardMode,req:Request,parent:AbortSignal,activity?:Activity,employee?:string):Promise<StandardRecord|null>{
  const csrf=csrfValue();
  if(!csrf)throw new StandardError('登录状态已失效，请重新登录。',401);
  const controller=new AbortController();
  const abort=()=>controller.abort();
  parent.addEventListener('abort',abort,{once:true});
  const timer=window.setTimeout(abort,9500);
  try{
    const response=await fetch('/api/p3/v1/rapido/standard/'+req.action,{
      method:'POST',mode:'same-origin',credentials:'same-origin',cache:'no-store',redirect:'error',signal:controller.signal,
      headers:{'Content-Type':req.action==='preview'?'application/octet-stream':'application/json','X-CSRF-Token':csrf,
        ...(mode==='PLATFORM'&&{'X-Rapido-Employee':employee??''}),
        ...(activity&&{'X-Rapido-Activity':activity.rule_id})},
      body:req.action==='preview'?req.file:req.action==='manual'?JSON.stringify(req.input):req.action==='confirm'?JSON.stringify({
        version:req.record.version,standard_sha256:req.record.standard_sha256,
      }):'{}',
    });
    const status=mode==='PLATFORM'?await accessStatus(response):response.status;
    if(status===401&&!parent.aborted)window.dispatchEvent(new CustomEvent('portal-auth-expired'));
    if(status===403&&req.action==='confirm')
      throw new StandardError('确认结果待核实，请检查品牌权限并核对当前版本，暂勿重复提交。',status);
    if(status===401||status===403)throw new StandardError('当前账号无法使用标准文件，请核对登录状态和品牌权限。',status);
    if(status===409)throw new StandardError('复查标准已变化，请重新核对当前版本并选择文件。',status);
    const result=await response.json().catch(()=>null);
    if(status===422 && nonempty(result?.error?.message))throw new StandardError(result.error.message,status);
    if(status!==200 || result?.mode!==mode ||
        (mode==='PLATFORM'&&result.record?.state==='CONFIRMED'&&result.record.confirmed_by!==employee) ||
        (result.record===null ? req.action!=='current' :
        !validRecord(result.record,req.action==='preview'||req.action==='manual'?'PREVIEW':'CONFIRMED',activity))){
      throw new StandardError('未取得有效的标准文件回执，请重新核对当前版本。',status);
    }
    return result.record;
  }finally{
    clearTimeout(timer);
    parent.removeEventListener('abort',abort);
  }
}

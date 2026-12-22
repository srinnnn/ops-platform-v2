import {csrfValue} from '../api/http.js';
import {PreviewAccessDenied,rapidoBrand,type Draft,type Promotion} from './rapidoPromotionApi';

export type VersionRef={activity_id:string;version:number;standard_sha256:string};
export type Version=VersionRef & {name:string;confirmed_at:string;configuration:'VERIFIED'|'UNKNOWN'|'DIFFERENT'|'NOT_SENT'};
type Check=VersionRef & {
  checked_at:string;outcome:'PASS'|'FAIL'|'UNKNOWN';issues:string[];missing_codes:string[];extra_codes:string[];
  differences:{field:string;expected:string;actual:string}[];
};
export type VersionDetail=Version & {standard:Promotion;reviews:Check[]};

const base='/api/p3/v1/brands/'+rapidoBrand+'/rapido-promotions';
const ref=(row:VersionRef):VersionRef=>({activity_id:row.activity_id,version:row.version,standard_sha256:row.standard_sha256});
const matches=(a:VersionRef,b:VersionRef)=>a.activity_id===b.activity_id&&a.version===b.version&&a.standard_sha256===b.standard_sha256;
export const optionKey=(row:Pick<VersionRef,'activity_id'|'version'>)=>row.activity_id+'/'+row.version;
export const localTime=(time:string)=>new Date(time).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
export const configurationText={
  VERIFIED:'模拟配置已读回，与确认标准一致。',DIFFERENT:'模拟配置与标准有差异，请到复查工作台核对。',
  UNKNOWN:'模拟配置结果待确认，请先复查，暂勿重复提交。',NOT_SENT:'已确认标准，尚未核实模拟配置。',
};

const invalid='版本或回执不完整，请重新读取确认记录。';
const uncertain='未收到完整回执，请先到复查工作台核对已确认版本，暂勿重复提交。';
export class UncertainConfirmation extends Error {
  constructor(){super(uncertain);}
}
const errors:Record<string,string>={
  RULE_NAME_TOO_LONG:'商家活动名称最多 20 个字符，请缩短名称后再预览。',
  INVALID_GOODS_MAPPING:'在模拟商品中没有唯一匹配，请检查货号后重新预览。',
  UNCHANGED:'与上一版相同，无需再次确认。',PREFLIGHT_REJECTED:'商品校验未通过，未提交配置，请检查活动档期和商品。',
  PREVIOUS_WRITE_UNKNOWN:'上一版模拟配置结果待确认，请先到复查工作台核对。',
  NO_BINDING:'未找到原活动关联，请先核对确认版本。',PREVIEW_CHANGED:'预览和提交内容不一致，请重新预览。',
};

async function request(action:'list'|'detail'|'confirm'|'review',body:object,signal:AbortSignal) {
  const csrf=csrfValue();
  if (!csrf) throw new PreviewAccessDenied('请重新登录后继续。');
  const path=action==='review'?'/api/p4/v1/rapido/promotion-reviews':action==='list'?base:base+'/'+action;
  const result=await fetch(path,{method:'POST',signal,credentials:'same-origin',cache:'no-store',redirect:'error',
    headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(body)})
    .catch(()=>{throw action==='confirm'?new UncertainConfirmation():new Error('暂时无法连接本地服务，请稍后重试。');});
  if(result.status===401 && !signal.aborted)window.dispatchEvent(new CustomEvent('portal-auth-expired'));
  if([401,403].includes(result.status))throw new PreviewAccessDenied('当前账号无法继续，请核对登录状态和品牌权限。');
  const data=await result.json().catch(()=>null);
  if(!result.ok){
    const code=data?.error?.code;
    if(Object.hasOwn(errors,code)){
      const at=/^codes\[(\d+)\]$/.exec(data.error.field);
      throw new Error((at?'第 '+(+at[1]+1)+' 个货号，':'')+errors[code]);
    }
    if(result.status===409)throw new Error('确认版本已变化，请重新选择活动后预览。');
    if(result.status===413)throw new Error('本次资料超出大小限制，无法完整提交。');
    throw action==='confirm'?new UncertainConfirmation():new Error('无法读取此版本，请核对确认记录后重试。');
  }
  if (result.status!==200 || data?.simulation!==true)throw action==='confirm'?new UncertainConfirmation():new Error(invalid);
  return data;
}

function valid(row:any):boolean {
  return typeof row?.activity_id==='string' && /^[0-9a-f]{32}$/.test(row.activity_id) &&
    Number.isSafeInteger(row.version) && row.version>0 && typeof row.standard_sha256==='string' &&
    /^[0-9a-f]{64}$/.test(row.standard_sha256) && Number.isFinite(Date.parse(row.confirmed_at)) &&
    typeof row.confirmed_by==='string' && !!row.confirmed_by && Object.hasOwn(configurationText,row.configuration);
}

export async function versions(signal:AbortSignal):Promise<Version[]> {
  const data=await request('list',{},signal);
  if(!Array.isArray(data.items)||!data.items.every((v:any)=>typeof v?.name==='string'&&v.name&&valid(v)))throw new Error(invalid);
  return data.items;
}

async function checked(version:VersionRef,data:any,action:string):Promise<VersionDetail> {
  const s=data.standard;
  const list=(v:any)=>Array.isArray(v) && v.every(x=>typeof x==='string');
  if(!valid(data)||!matches(data,version)||s?.brand_id!==rapidoBrand||s.shop_id!=='sit-rapido-review'||
    s.schema!=='rapido-promotion-v1'||s.state!=='DRAFT'||typeof s.name!=='string'||!list(s.codes)||
    !Array.isArray(s.tiers)||!s.tiers.length||!['ALL','SELECTED'].includes(s.scope)||
    !['AMOUNT_OFF','QUANTITY_DISCOUNT'].includes(s.kind)||typeof s.starts_at!=='string'||typeof s.ends_at!=='string')
    throw new Error(invalid);
  const canonical=JSON.stringify(s,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)
    ?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical));
  if(Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('')!==version.standard_sha256)
    throw new Error(invalid);
  const rows=(data as VersionDetail).reviews;
  if(!Array.isArray(rows)||(action==='review'&&!rows.length)||rows.some(r=>!r||!matches(r,version)||
    !Number.isFinite(Date.parse(r.checked_at))||!['PASS','FAIL','UNKNOWN'].includes(r.outcome)||
    !list(r.missing_codes)||!list(r.extra_codes)||!list(r.issues)||!Array.isArray(r.differences)||
    r.differences.some(d=>!d||![d.field,d.expected,d.actual].every(t=>typeof t==='string'))||
    (r.outcome==='PASS'&&!!(r.issues.length||r.missing_codes.length||r.extra_codes.length||r.differences.length))))
    throw new Error(invalid);
  return {...data,name:s.name,standard:s,reviews:rows};
}

export async function readVersion(v:VersionRef,signal:AbortSignal,review=false){
  const action=review?'review':'detail';
  return checked(v,await request(action,ref(v),signal),action);
}

export async function confirmVersion(v:VersionRef,draft:Draft,signal:AbortSignal){
  const {name,kind,starts_at,ends_at,scope,codes,tiers}=draft.standard;
  const input={name,kind,starts_at,ends_at,scope,codes,tiers};
  const data=await request('confirm',{...ref(v),input},signal);
  return checked(v,data,'confirm').catch(()=>{throw new UncertainConfirmation();});
}

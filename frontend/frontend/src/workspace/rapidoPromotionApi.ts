import {csrfValue} from '../api/http.js';
import type {Application} from './catalog';

export const rapidoBrand = '842552234f8c9496f6c55ba2359ae221';
const brand = rapidoBrand;
const appId = 'p3-rapido-promotion';
export function isRapidoPromotion(brandId:string, app:Application) {
  return brandId===brand && app.module_id==='P3' && app.application_id===appId &&
    app.active && app.actions.includes('view');
}

export type Promotion = {
  name:string; starts_at:string; ends_at:string; kind:'AMOUNT_OFF'|'QUANTITY_DISCOUNT';
  tiers:{threshold:string;value:string}[]; scope:'ALL'|'SELECTED'; codes:string[];
};
export type Draft = {standard:Promotion; standard_sha256:string};
export type PromotionBuffer = {activityKey?:string;current?:{
  revision:number; name:string; start:string; end:string; tiers:string; codes:string;
  kind:Promotion['kind']; scope:Promotion['scope']|'';
  coverage?:'RAPIDO'|'RAPIDO_BEANPOLE';exclusion?:'UNKNOWN'|'NONE'|'LIST';excluded?:string;
  base?:{activity_id:string;version:number};
  confirming?:{activity_id:string;version:number;standard_sha256:string};
}};

const errors:Record<string,string> = {
  INVALID_TEXT:'请填写有效的活动名称，最多 160 个字符。', INVALID_TIMESTAMP:'请检查活动日期和时间。',
  BEIJING_TIME_REQUIRED:'请按北京时间填写档期。', PROMOTION_WINDOW_INVALID:'结束时间要晚于开始时间。',
  INVALID_KIND:'请选择满减或满件折。', INVALID_TIERS:'请至少填写一档优惠。',
  INVALID_AMOUNT:'请填写大于零的金额，整数最多 12 位，小数最多 2 位。',
  REDUCTION_EXCEEDS_THRESHOLD:'减免金额不能高于门槛。', INVALID_QUANTITY:'件数须为正整数。',
  INVALID_DISCOUNT:'折扣须大于 0 且不超过 10，例如 8.5 表示八五折。',
  THRESHOLD_NOT_INCREASING:'门槛须比上一档高，请检查重复或顺序。',
  INVALID_SCOPE:'请选择参加活动的商品范围。', ALL_WITH_CODES:'全部商品不能同时指定货号。',
  CODES_REQUIRED:'请填写参加活动的货号。', INVALID_CODE:'货号不能为空或带有空格，请用英文逗号或换行分隔。',
  DUPLICATE_CODE:'货号重复，请只保留一次。',
};

function explain(code:string, field:string) {
  const at = /^(tiers|codes)\[(\d+)\]/.exec(field);
  const where = at ? (at[1]==='tiers'?'第 '+(+at[2]+1)+' 档':'第 '+(+at[2]+1)+' 个货号')+'，' : '';
  return where + (Object.hasOwn(errors,code) ? errors[code] : '请核对活动信息后重新预览。');
}

function decimal(value:string) {
  const [integer,fraction='']=value.split('.');
  let end=fraction.length;
  while (end>0 && fraction[end-1]==='0') end--;
  return integer.replace(/^0+(?=\d)/,'')+(end?'.'+fraction.slice(0,end):'');
}

function matches(reply:any, input:Promotion):reply is Draft {
  const s=reply?.standard;
  if (!s || reply.brand_id!==brand || reply.application_id!==appId || reply.source!=='SUPPLIED_SNAPSHOT' ||
      reply.writes_performed!==0 || reply.status!=='PREVIEW_READY' || !Array.isArray(reply.issues) || reply.issues.length ||
      s.state!=='DRAFT' || s.schema!=='rapido-promotion-v1' || s.brand_id!==brand || s.shop_id!=='sit-rapido-review' ||
      typeof reply.standard_sha256!=='string' || typeof reply.preview_sha256!=='string' ||
      !/^[a-f0-9]{64}$/.test(reply.standard_sha256) || !/^[a-f0-9]{64}$/.test(reply.preview_sha256) ||
      s.name!==input.name || s.starts_at!==input.starts_at || s.ends_at!==input.ends_at ||
      s.kind!==input.kind || s.scope!==input.scope || s.enabled!==true || s.members!=='ALL' ||
      s.period!=='DAILY' || s.time_limit!==false || s.allow_coupon!==true || s.allow_points!==false ||
      s.allow_cash_coupon!==false || s.restore_market_price!==false || s.allow_red_packet!==false || s.allow_balance!==false ||
      !Array.isArray(s.tiers) || s.tiers.length!==input.tiers.length || !Array.isArray(s.codes) ||
      s.codes.length!==input.codes.length || reply.summary?.tier_count!==s.tiers.length ||
      reply.summary?.code_count!==s.codes.length) return false;
  const codes=new Set(s.codes);
  return codes.size===s.codes.length && input.codes.every(code=>codes.has(code)) &&
    input.tiers.every((row,i)=> {
      const actual=s.tiers[i];
      return typeof actual?.threshold==='string' && typeof actual.value==='string' &&
        /^\d+(\.\d+)?$/.test(actual.threshold) && /^\d+(\.\d+)?$/.test(actual.value) &&
        decimal(actual.threshold)===decimal(row.threshold) && decimal(actual.value)===decimal(row.value);
    });
}

export class PreviewAccessDenied extends Error {}

export async function previewPromotion(input:Promotion, signal:AbortSignal):Promise<Draft> {
  const csrf=csrfValue();
  if (!csrf) throw new PreviewAccessDenied('登录状态已失效，请重新登录后预览。');
  const response=await fetch('/api/p3/v1/brands/'+brand+'/rapido-promotion-previews',{
    method:'POST', signal, credentials:'same-origin', redirect:'error', cache:'no-store',
    headers:{'Content-Type':'application/json','X-CSRF-Token':csrf}, body:JSON.stringify(input),
  });
  if (response.status===401) {
    if (!signal.aborted) window.dispatchEvent(new CustomEvent('portal-auth-expired'));
    throw new PreviewAccessDenied('登录已失效，请重新登录。');
  }
  if (response.status===403) throw new PreviewAccessDenied('当前账号无法预览，请核对登录状态和品牌权限。');
  if (response.status===413) throw new Error('本次活动资料超过 2 MiB，无法完整预览。请核对货号清单。');
  const reply=await response.json().catch(()=>null);
  if (response.status===422) throw new Error(explain(reply?.error?.code,reply?.error?.field));
  if (!response.ok) throw new Error('暂时无法使用常规促销预览，请稍后重试。');
  if (!matches(reply,input)) throw new Error('返回的标准与本次活动不符，请重新预览。');
  return reply;
}

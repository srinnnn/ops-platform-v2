export const COMMON='通用';
const FIXED_COMMON=Object.freeze({
  '描述是否显示在推广领券页面':'否','是否开启自叠加':'否','是否与其它券叠加':'否',
  '是否特定券':'否','是否参加常规促销':'是','是否计算运费':'否','是否计算分销提成':'是',
  '积分叠加使用':'否','储值卡叠加使用':'否','允许转赠':'否','优惠券分享按钮':'否','详情页显示领劵入口':'否'
});
export const FIXED_RULES=Object.freeze({
  '满减券':Object.freeze({...FIXED_COMMON,'是否还原商品原价':'否'}),
  '折扣优惠券':Object.freeze({...FIXED_COMMON,'是否折上折':'是'})
});
export const RULE_FIELDS=['描述是否显示在推广领券页面','是否开启自叠加','是否与其它券叠加','是否特定券','是否参加常规促销','是否折上折','是否还原商品原价','是否计算运费','是否计算分销提成','前端隐藏优惠券面额区域','积分叠加使用','储值卡叠加使用','允许转赠','优惠券分享按钮','详情页显示领劵入口'];
export function recordKey(record){return new URL(record.url).searchParams.get('type_id')||record.url;}
export function recordFingerprint(record){return JSON.stringify(record.publicationStatus?[record.fields,record.pageSchema,record.publicationStatus]:[record.fields,record.pageSchema]);}
export function effectiveRules(record,rules={}){
  const type=record.fields['优惠券类型']||'';
  return {...rules[COMMON],...rules[type],...FIXED_RULES[type]};
}
export function inspectRules(record,rules={}){
  const labels=new Set((record.pageSchema||[]).map(x=>x.label));
  if(labels.has('订单满')&&Object.hasOwn(record.fields,'前端隐藏优惠券面额区域'))labels.add('前端隐藏优惠券面额区域');
  const fixed=FIXED_RULES[record.fields['优惠券类型']]||{};
  return Object.entries(effectiveRules(record,rules)).filter(([field,value])=>(value==='是'||value==='否')&&(Object.hasOwn(fixed,field)||labels.has(field))).map(([field,expected])=>{
    const actual=record.fields[field]??'';
    return {field,expected,actual,fixed:Object.hasOwn(fixed,field),status:actual===''?'unknown':actual===expected?'match':'different'};
  });
}
export function ruleFingerprint(record,rules){return JSON.stringify(inspectRules(record,rules).map(({field,expected})=>[field,expected]).sort(([a],[b])=>a.localeCompare(b)));}
export function reviewState(record,saved,rules){
  if(!saved)return 'pending';
  if(saved.data!==recordFingerprint(record)||saved.rules!==ruleFingerprint(record,rules))return 'stale';
  return saved.status;
}

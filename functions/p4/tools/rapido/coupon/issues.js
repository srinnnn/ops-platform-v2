import {recordKey,inspectRules,reviewState} from './review.js';
export function collectCouponIssues(state){
  const issues=[];
  function add(record,type,field,reason,extra={}){
    const key=record?.url?recordKey(record):'',number=record?.number||'';
    issues.push({id:JSON.stringify([key,type,field,reason]),recordKey:key,number,name:record?.fields?.['优惠券名称']||'',type,field,reason,...extra});
  }
  for(const record of state.records||[]){
    for(const check of inspectRules(record,state.rules||{}))if(check.status!=='match')add(record,check.status==='unknown'?'待确认':check.fixed?'固定配置异常':'规则差异',check.field,check.status==='unknown'?'未读到核对字段或值，请查看后台。':check.fixed?'不符合已确认的券型固定配置，请核对后台设置。':'与参考规则不同，仅作提醒，由人工按品牌要求确认。',{expected:check.expected,actual:check.actual,fixed:check.fixed});
    for(const warning of record.warnings||[])add(record,'待确认','读取待确认',String(warning));
    const saved=state.reviews?.[recordKey(record)],status=reviewState(record,saved,state.rules||{});
    if(status==='problem')add(record,'人工标记有问题','人工复核',saved?.note||'已由人工标记有问题。');
    else if(status==='stale')add(record,'需重新确认','人工复核','优惠券内容或参考规则已变化，请重新确认。');
  }
  for(const issue of state.issues||[]){const entry=issue.entry||{};add({url:entry.url,number:entry.number,fields:{'优惠券名称':entry.name||''}},'读取失败','详情读取',issue.error||'读取失败');}
  return issues;
}

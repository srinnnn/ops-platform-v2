const clean=value=>String(value??'').trim();
export function publicationStatus(record){
  const fields=record.fields||{};
  const value=clean(fields['发布状态']||fields['优惠券状态']||fields['状态']||record.publicationStatus);
  if(/^(未发布|待发布|草稿|未上架)$/.test(value))return {text:value,unpublished:true};
  return {text:value||'发布状态未读到',unpublished:false};
}
// Backend timestamps without a timezone are displayed and compared in China time.
export function parseCouponTime(value){
  const match=clean(value).match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if(!match)return null;
  const [year,month,day,hour,minute,second]=match.slice(1).map((part,i)=>part===undefined&&i===5?0:Number(part));
  const utc=Date.UTC(year,month-1,day,hour,minute,second),date=new Date(utc);
  if(year<1900||month<1||month>12||date.getUTCFullYear()!==year||date.getUTCMonth()!==month-1||date.getUTCDate()!==day||hour>23||minute>59||second>59)return null;
  return utc-8*3600000;
}
export function formatCouponTime(value){return new Date(value).toLocaleString('sv-SE',{timeZone:'Asia/Shanghai',hour12:false});}
export function couponWindow(record,now=Date.now()){
  const fields=record.fields||{},startText=clean(fields['有效期—开始时间']),endText=clean(fields['有效期—结束时间']);
  const duration=Object.entries(fields).find(([key,value])=>/^有效期（.+）$/.test(key)&&clean(value));
  const type=clean(fields['有效期类型']);
  const base={record,startText,endText,publication:publicationStatus(record)};
  if(/领(?:券|取)|领取后|相对/.test(type)||duration){
    if(duration&&startText&&endText&&!/领(?:券|取)|领取后|相对/.test(type))return {...base,stage:'待确认',reason:'同时读到固定日期和相对有效时长，请确认后台有效期类型。'};
    if(!duration||!Number.isFinite(Number(duration[1]))||Number(duration[1])<=0)return {...base,stage:'待确认',reason:'规则为领取后有效，但未读到可确认的有效时长，请核查后台。'};
    const unit=duration[0].match(/^有效期（(.+)）$/)?.[1]||'';
    return {...base,relative:true,stage:'领券后有效',reason:`领取后 ${duration[1]} ${unit}有效；实际起止取决于领取时间，不参与固定日期重叠比较。`};
  }
  if(!startText||!endText)return {...base,stage:'待确认',reason:'未读到完整的有效期开始和结束时间，请核查后台配置。'};
  const start=parseCouponTime(startText),end=parseCouponTime(endText);
  if(start===null||end===null)return {...base,stage:'待确认',reason:'有效期日期无效或缺少时分，不能可靠比较时间。'};
  if(start>=end)return {...base,stage:'待确认',reason:'有效期开始时间必须早于结束时间，请核查。'};
  return {...base,start,end,stage:now<start?'尚未开始':now>end?'已结束':'有效期内'};
}
function lower(values,value){let a=0,b=values.length;while(a<b){const m=(a+b)>>1;if(values[m]<value)a=m+1;else b=m;}return a;}
function upper(values,value){let a=0,b=values.length;while(a<b){const m=(a+b)>>1;if(values[m]<=value)a=m+1;else b=m;}return a;}
export function analyzeCouponTimes(records=[],now=Date.now()){
  const windows=records.map(record=>couponWindow(record,now)),valid=windows.filter(item=>item.start!==undefined).sort((a,b)=>a.start-b.start||a.end-b.end),relative=windows.filter(item=>item.relative),pending=windows.filter(item=>item.start===undefined&&!item.relative);
  const starts=valid.map(item=>item.start),ends=valid.map(item=>item.end).sort((a,b)=>a-b);
  let strictTotal=0,touchingTotal=0;
  for(const item of valid){item.overlapCount=lower(starts,item.end)-upper(ends,item.start)-1;item.boundaryCount=(upper(starts,item.end)-lower(starts,item.end))+(upper(ends,item.start)-lower(ends,item.start));strictTotal+=item.overlapCount;touchingTotal+=item.boundaryCount;}
  return {windows,valid,relative,pending,overlapCount:strictTotal/2,boundaryCount:touchingTotal/2,upcomingCount:windows.filter(item=>item.stage==='尚未开始').length,unpublishedCount:windows.filter(item=>item.publication.unpublished).length};
}
export function timePairPage(analysis,{query='',filter='all',page=0,pageSize=20}={}){
  const q=query.trim().toLowerCase();
  const matches=item=>(!q||`${item.record.number||''} ${item.record.fields?.['优惠券名称']||''}`.toLowerCase().includes(q))&&(filter==='all'||filter==='unpublished'&&item.publication.unpublished||filter==='upcoming'&&item.stage==='尚未开始');
  const selected=analysis.valid.filter(matches),selectedSet=new Set(selected),starts=selected.map(item=>item.start),ends=selected.map(item=>item.end).sort((a,b)=>a-b);
  const total=selected.reduce((sum,item)=>sum+item.overlapCount+item.boundaryCount-(upper(starts,item.end)-lower(ends,item.start)-1)/2,0);
  const pages=Math.max(1,Math.ceil(total/pageSize)),actualPage=Math.max(0,Math.min(page,pages-1)),items=[];let skipped=0;
  outer:for(let i=0;i<analysis.valid.length;i++){
    const a=analysis.valid[i];
    for(let j=i+1;j<analysis.valid.length;j++){
      const b=analysis.valid[j];if(b.start>a.end)break;
      if(!selectedSet.has(a)&&!selectedSet.has(b))continue;
      if(skipped++<actualPage*pageSize)continue;
      const start=Math.max(a.start,b.start),end=Math.min(a.end,b.end);
      items.push({a,b,start,end,boundary:start===end});if(items.length===pageSize)break outer;
    }
  }
  return {items,total,pages,page:actualPage};
}
export function timeReviewSnapshot(records){
  const result=analyzeCouponTimes(records);
  return {timezone:'Asia/Shanghai',computedAt:new Date().toISOString(),fixedCount:result.valid.length,relativeCount:result.relative.length,pendingCount:result.pending.length,overlapCount:result.overlapCount,boundaryCount:result.boundaryCount,windows:result.windows.map(item=>({number:item.record.number,url:item.record.url,name:item.record.fields?.['优惠券名称'],publication:item.publication.text,stage:item.stage,start:item.startText,end:item.endText,reason:item.reason,overlapCount:item.overlapCount,boundaryCount:item.boundaryCount}))};
}

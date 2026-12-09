// Structural completeness only. All business checks and fingerprints come from Functions.
export function couponId(record){
  const url=new URL(record.url);
  if(url.origin!=='https://innoadmin.innourl.cn'||url.pathname!=='/inno/bonus.php')throw Error('优惠券来源不一致');
  const ids=url.searchParams.getAll('type_id');
  if(ids.length!==1||!ids[0])throw Error('优惠券标识缺失或重复');
  return ids[0];
}
export function assertCompleteCapture(job,ids){
  if(job.mode!=='done'||!Array.isArray(job.issues)||job.issues.length||job.queue.length||job.retryQueue?.length||job.nextUrl||!job.visited.length||job.paginationComplete!==true)throw Error('采集尚未完整结束，请继续或重试失败项');
  const actual=job.records.map(couponId);
  if(!Array.isArray(ids)||!ids.length||new Set(ids).size!==ids.length||new Set(actual).size!==actual.length||actual.length!==ids.length||ids.some(id=>!actual.includes(id)))throw Error('指定优惠券尚未全部采集');
  if(job.total!=null&&job.discovered.length!==job.total)throw Error('优惠券分页数量不一致');
  return {collection_complete:true,records:job.records};
}
export function couponReviewPacket(context,msg){
  const state=context.coupon_state,row=state?.records?.find(r=>r.key===msg.key);
  if(!state?.capture_sha256||!row||!Number.isInteger(state.revision)||msg.expected_revision!==state.revision)throw Error('人工意见版本已更新，请刷新后重新确认');
  if(msg.data!==row.data||msg.rules!==row.rules)throw Error('内容或参考规则已更新，请重新确认');
  if(!['pending','passed','problem'].includes(msg.status)||typeof msg.note!=='string'||msg.note.length>500)throw Error('复核状态无效或备注超过500字');
  return {standard_sha256:context.standard_sha256,capture_sha256:state.capture_sha256,expected_revision:state.revision,
    reviews:[{coupon_id:msg.key,status:msg.status,note:msg.note}]};
}

export function sameRawRecords(left,right){
  const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value;
  return JSON.stringify(stable(left))===JSON.stringify(stable(right));
}

// The legacy coupon page exposes a merchant context, not a selected shop.
// GG01 and native ID 19507 remain the approved expected mapping, not page facts.
export function assertRapidoCouponIdentity(context,observation){
  if(context?.tool!=='rapido'||context.application_id!=='p4-rapido-review'||context.operation!=='coupon'||context.shop_id!=='sit-rapido-review')throw Error('优惠券任务不在已确认的RAPIDO范围内');
  const ids=context.coupon_ids;
  if(!Array.isArray(ids)||!ids.length||new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(id)))throw Error('冻结优惠券范围未确认');
  if(!observation||observation.source!=='LIVE_COUPON_DOM')throw Error('缺少当前网页的商家身份事实，已停止采集');
  let url;
  try{url=new URL(observation.source_url);}catch{throw Error('商家身份事实来源未确认');}
  if(url.origin!=='https://innoadmin.innourl.cn'||url.pathname!=='/inno/bonus.php'||url.username||url.password||!['','list','edit'].includes(url.searchParams.get('act')||''))throw Error('商家身份事实来源不一致');
  if(observation.subject_count!==1||observation.subject!=='三星法绅')throw Error('当前网页主体不唯一或与三星法绅不一致，已停止采集');
  if(url.searchParams.get('act')==='edit'&&!ids.includes(couponId({url:url.href})))throw Error('当前详情不在冻结优惠券范围内');
  return {version:1,context_kind:'MERCHANT_GLOBAL',source_url:url.href,subject_selector:'.login_brand',
    subject_count:1,subject:observation.subject,coupon_ids:[...ids],
    expected_shop:{internal_scope:'sit-rapido-review',code:'GG01',native_id:'19507',name:'微信小程序RD BP'},
    coupon_shop_scope:'UNKNOWN',coupon_brand_scope:'UNKNOWN'};
}

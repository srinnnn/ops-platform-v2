// Price comparison and export from Nespresso 2.1.4.6 core.mjs.
export const statuses=['草稿','待审核','审核中','审核通过（初审通过）','排期待确认','已排期待发布（终审通过）','异常','已发布设定','活动中'];
export function normalize(v){return String(v??'').normalize('NFKC').toLowerCase().replace(/[\s·]/g,'');}
export function cents(v){
  if(v===null||v===undefined||String(v).trim()==='')return null;
  const amount=String(v).trim().replace(/^[¥￥]\s*/,'');
  if(!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(amount))return null;
  const s=amount.replace(/,/g,'');
  const [a,b='']=s.split('.'); const n=Number(a)*100+Number(b.padEnd(2,'0'));
  return Number.isSafeInteger(n)?n:null;
}
export function review(record,source,overrides={}){
  const base={...record,reference:null,expected:null,difference:null};
  const id=v=>String(v??'').trim();
  const named=source.filter(s=>normalize(s.name)===normalize(record.spec));
  const sameId=s=>id(s.productId)&&id(record.productId)&&id(s.productId)===id(record.productId);
  const idProblem=(refs)=>({...base,reference:refs.length===1?refs[0]:null,result:'商品ID不一致',matchMethod:'名称匹配，商品ID校验未通过',idCheck:'后台ID '+id(record.productId)+'；表格ID '+[...new Set(refs.map(s=>id(s.productId)))].join('、'),candidates:refs});
  let candidates=named.filter(s=>sameId(s)||!id(s.productId)||!id(record.productId));
  if(!overrides[record.key]&&!candidates.length&&named.length)return idProblem(named);
  let singleId=false;
  if(!candidates.length&&record.singleSku===true&&record.productId){const byId=source.filter(s=>s.productId===record.productId);if(byId.length===1){candidates=byId;singleId=true;}}
  const saved=overrides[record.key];
  if(saved){candidates=source.filter(s=>s.key===saved);base.matchMethod='人工指定';}
  else base.matchMethod=singleId?'单规格商品ID唯一匹配':'名称精确匹配';
  if(candidates.length!==1){
    const related=candidates.length?candidates:source.filter(s=>record.productId&&s.productId===record.productId);
    return {...base,result:related.length?'匹配待确认':'未匹配',candidates:related};
  }
  const ref=candidates[0],a=cents(record.price),b=cents(ref.price);
  if(id(ref.productId)&&id(record.productId)&&!sameId(ref))return idProblem([ref]);
  if(!id(ref.productId)||!id(record.productId))return {...base,reference:ref,expected:ref.price,result:'商品ID待确认',idCheck:'后台或表格缺少商品ID，无法完成归属校验',candidates};
  base.idCheck='商品ID一致';
  if(a===null||b===null)return {...base,reference:ref,expected:ref.price,result:'数据异常',candidates};
  return {...base,reference:ref,expected:b/100,difference:(a-b)/100,result:a===b?'一致':'价格不一致',candidates};
}
export function toCsv(rows){
  const columns=[['activity','活动名称'],['status','报名状态'],['productId','商品ID'],['marketingId','营销ID'],['spec','后台规格'],['skuId','SKU ID'],['sourceName','表格商品名称'],['expected','报名价'],['price','闪降活动价'],['difference','差额'],['result','结果'],['matchMethod','匹配方式'],['sourceRow','表格位置'],['source','采集方式'],['time','采集时间']];
  const quote=v=>'"'+(typeof v==='number'&&Number.isFinite(v)?String(v):String(v??'').replace(/^[=+@\-]/,"'$&")).replace(/"/g,'""')+'"';
  return '\uFEFF'+[columns.map(x=>quote(x[1])).join(','),...rows.map(r=>columns.map(([k])=>quote(k==='sourceName'?r.reference?.name:k==='sourceRow'?r.reference?`${r.reference.sheet} 第${r.reference.row}行`:'':r[k])).join(','))].join('\r\n');
}

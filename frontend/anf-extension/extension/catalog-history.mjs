// V24 export history is an ordered result, not an acknowledgement for the
// newest row. A caller must supply the trusted store contract and its evidence.
const check=(ok,reason)=>{if(!ok)throw Error('CATALOG_'+reason);};
const id=value=>typeof value==='string' && /^[1-9]\d{0,29}$/.test(value);
const key=value=>id(value)?value:Number.isSafeInteger(value)&&value>0?String(value):undefined;
const nonempty=value=>typeof value==='string' && Boolean(value.trim());
const digest=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const hash=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
  n=>n.toString(16).padStart(2,'0')).join('');
const checks=['all_goods_scope','split_10000_spu','sku_total_standard_prices','scoped_task_identity',
  'download_complete','record_status_mapping','record_order_newest_first','zip_container_members',
  'exclusive_operator_confirmed','record_scope_normalization'];

function allGoods(query,shop){
  if(typeof query==='string'){
    try{query=JSON.parse(query);}catch{return false;}
  }
  return query?.type===2 && key(query.storeId)===shop &&
    Object.keys(query).every(k=>['storeId','type','page','pageSize','pageOrders'].includes(k));
}

export async function verifyCatalogContract(task,input,bytes){
  const c=structuredClone(input);
  check(c?.brand_code===task.brand && c.store_id===task.shop_id && c.store_name===task.store_name &&
    id(c.operator_id) && nonempty(c.version) && nonempty(c.event_type) &&
    (!Object.hasOwn(task,'contract_version') || c.version===task.contract_version) &&
    c.container_format==='ZIP' && c.record_status_rule==='GOODS_COUNTS_V1' &&
    c.exclusive_operator===true && Number.isInteger(c.binding_window_seconds) &&
    c.binding_window_seconds>0 && c.binding_window_seconds<=120 &&
    typeof c.all_goods_query==='object' && allGoods(c.all_goods_query,c.store_id) &&
    nonempty(c.evidence_file) && !/[\\/:]|\p{C}/u.test(c.evidence_file) && !['.','..'].includes(c.evidence_file) &&
    digest(c.evidence_sha256) && bytes instanceof Uint8Array && bytes.length>0,'CONTRACT');
  const snapshot=new Uint8Array(bytes);
  check(await hash(snapshot)===c.evidence_sha256,'EVIDENCE');
  let evidence;
  try{evidence=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(snapshot));}
  catch{throw Error('CATALOG_EVIDENCE');}
  check(evidence?.kind==='CATALOG_EXPORT_CONTRACT_EVIDENCE' &&
    checks.every(name=>evidence.checks?.[name]===true),'EVIDENCE');
  for(const field of ['brand_code','store_name','store_id','operator_id','event_type',
      'container_format','exclusive_operator','binding_window_seconds','record_status_rule']){
    check(c[field]===evidence[field],'EVIDENCE');
  }
  if(c.identity_encoding==='SHA256_NAMES_V1'){
    const empty=await hash(new Uint8Array());
    check(evidence.identity_encoding===c.identity_encoding &&
      ['operator_name','operator_display_name'].every(name=>!Object.hasOwn(c,name) &&
        !Object.hasOwn(evidence,name) && digest(c[name+'_sha256']) &&
        c[name+'_sha256']!==empty && c[name+'_sha256']===evidence[name+'_sha256']),'EVIDENCE');
  } else {
    check(c.identity_encoding===undefined && nonempty(c.operator_name) && nonempty(c.operator_display_name),'CONTRACT');
  }
  for(const record of [c,evidence]){
    const values=record.record_status_values;
    check(values && Object.keys(values).length===3 &&
      JSON.stringify(values.pending)==='["0","1","2"]' && JSON.stringify(values.complete)==='["3"]' &&
      JSON.stringify(values.failed)==='[]','EVIDENCE');
  }
  check(typeof evidence.all_goods_query==='object' && allGoods(evidence.all_goods_query,c.store_id) &&
    Object.keys(c.all_goods_query).length===Object.keys(evidence.all_goods_query).length &&
    Object.keys(c.all_goods_query).every(k=>JSON.stringify(c.all_goods_query[k])===JSON.stringify(evidence.all_goods_query[k])),
    'EVIDENCE');
  // Do not copy operator names, URLs, or the full evidence into the journal.
  return {version:c.version,eventType:c.event_type,operator:c.operator_id,
    windowSeconds:c.binding_window_seconds,evidence:c.evidence_sha256};
}

// History timestamps without an offset are Shanghai wall time, regardless
// of the computer's time zone. Reject rollover dates instead of normalizing them.
function createdAt(value){
  const parts=typeof value==='string' &&
    /^(\d{4}-\d\d-\d\d)[T ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(Z|[+-]\d\d:\d\d)?$/.exec(value);
  check(parts && Number.isFinite(Date.parse(parts[1])) &&
    new Date(parts[1]).toISOString().slice(0,10)===parts[1],'HISTORY');
  const timestamp=parts[2]?value:value.replace(' ','T')+'+08:00';
  check(Number.isFinite(Date.parse(timestamp)),'HISTORY');
  return timestamp;
}

function scoped(history,shop,operator,after){
  // Each page carries the original HTTP response and whether the verified
  // pagination control was enabled. Only a page older than the cut-off may
  // end a scan with a next page still available.
  const pages=history?.pages;
  check(Array.isArray(pages) && pages.length>0 && pages.length<=10000,'HISTORY');
  let previous=Infinity;
  const seen=new Set(),rows=[];
  for(const [index,page] of pages.entries()){
    const list=page?.body?.data?.list;
    check(page?.status===200 && Array.isArray(list) && typeof page.more==='boolean' &&
      (!page.more || list.length>0) && (page.more || index===pages.length-1),'HISTORY');
    for(const item of list){
      const id=key(item?.id),store=key(item?.storeId),user=key(item?.userId);
      check(id && user && store && !seen.has(id),'HISTORY');
      seen.add(id);
      const created=createdAt(item.createTime), ms=Date.parse(created);
      check(ms<=previous,'HISTORY');
      previous=ms;
      if(store===shop && user===operator && ms>=after)rows.push({item,id,created,ms});
    }
  }
  check(!pages.at(-1).more || previous<after,'HISTORY');
  return rows;
}

export function catalogBaseline(history,shop,operator,now,skew=2000){
  return scoped(history,shop,operator,now-skew).map(row=>row.id);
}

export function catalogRecord(history,intent,contract,bound){
  const start=Date.parse(intent.submitted_after);
  const baseline=new Set(intent.baseline_ids);
  const bape=intent.brand_code==='BAPE' && intent.store_id==='22' && intent.contract_version==='BAPE_STORE22_V1';
  const matches=scoped(history,intent.store_id,intent.operator_id,start-(bape?5000:2000))
    .filter(row=>!baseline.has(row.id) && row.ms<=start+contract.windowSeconds*1000);
  check(matches.length<=1,'AMBIGUOUS');
  const [record]=matches;
  if(bound)check(record?.id===bound.id && record.ms===Date.parse(bound.createTime),'CHANGED');
  if(!record)return;
  const {item,id,created}=record;
  const type=Number.isSafeInteger(item.eventType)?String(item.eventType):item.eventType;
  check(type===contract.eventType && allGoods(item.queryContent,intent.store_id),'AMBIGUOUS');
  const status=Number.isSafeInteger(item.eventStatus)?String(item.eventStatus):item.eventStatus;
  check(['0','1','2','3'].includes(status),'HISTORY');
  check(item.fileName==null || typeof item.fileName==='string','HISTORY');
  const row={id,createTime:created,state:'pending'};
  if(status!=='3')return row;
  check(item.successCount===intent.expected_products && item.failureCount===0,'INCOMPLETE');
  if(bape ? item.fileResult!==true : item.filePath==null||item.filePath==='')return row;
  check(bape||nonempty(item.filePath),'INCOMPLETE');
  check(typeof item.fileName==='string' &&
    /^[^<>:"/\\|?*\p{C}]{1,200}\.zip$/iu.test(item.fileName),'INCOMPLETE');
  return {...row,state:'ready',fileName:item.fileName};
}

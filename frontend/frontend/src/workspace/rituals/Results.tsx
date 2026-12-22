import {useEffect,useRef,useState} from 'react';
import {channelNames, messageOf, outcomes, request, type Row, type Task} from './task';

function canonical(_key:string,value:unknown){
  return value&&typeof value==='object'&&!Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0)):value;
}
const explanations:Record<string,string>={
  NOT_LIVE:'未上架，请核对上架计划',NOT_FOUND:'未找到商品，请核对店铺与款号',
  CHANNEL_NOT_READ:'渠道未读取，请核对登录状态',SHOP_IDENTITY_UNVERIFIED:'店铺身份待确认',
  CATALOGUE_INCOMPLETE:'商品目录未读全',CAPTURE_EXPIRED:'采集资料已过期',
  CODE_SCOPE_NOT_READ:'款号未查全',DUPLICATE_SKU_EVIDENCE:'规格记录重复',
  SKU_FIELDS_INCOMPLETE:'价格或规格信息不完整，请核对商品后台'
};
const explain=(reasons:string[])=>reasons.map(code=>Object.hasOwn(explanations,code)?explanations[code]:'资料不完整，请核对商品后台').join('，');
const money=(v:number|null)=>v===null?'待核对':(v/100).toFixed(2);
function rowsFor(row:Row){
  return (Object.keys(channelNames) as (keyof typeof channelNames)[]).flatMap(key=>{
    const ch=row.channels[key];
    if(!ch)return [];
    const note=explain(ch.reasons);
    return (ch.matches.length?ch.matches:[null]).map(m=>({
      channel:channelNames[key],spec:m?.specification?.trim()||'待核对',sku:m?.sku_id??'—',product:m?.product_id??'—',price:money(m?.price_minor??null),
      delta:money(m?.difference_minor??null),status:m?.status??ch.status,note
    }));
  });
}
function standardSpecs(task:Task){
  return new Map(task.parameters?.rows?.map(r=>[r.code,r.specification?.trim()||'待核对']));
}
export function priceTable(rows:Row[],specs=new Map<string,string>()){
  const table=[['款号','商品名称','标准价（元）','渠道','商品编号','规格编号','售价（元）','差额（元）','核验结论','待处理原因','标准规格','渠道规格']];
  for(const row of rows)for(const line of rowsFor(row))table.push([row.code,row.name,money(row.price_minor),
    line.channel,line.product,line.sku,line.price,line.delta,outcomes[line.status],line.note,specs.get(row.code)||'待核对',line.spec]);
  return '\ufeff'+table.map((cols,i)=>cols.map((value,j)=>{
    const safe=i>0&&![2,6,7].includes(j)&&(/^[\s\uFEFF]*[=+@-]/u.test(value)||/^[\t\r\n]/.test(value)||/^0\d+$/.test(value))?"'"+value:value;
    return '"'+safe.replaceAll('"','""')+'"';
  }).join(',')).join('\r\n');
}

export default function Results({task,download,onDenied}:{task:Task;download:boolean;onDenied:(e:unknown)=>void}){
  const {rows,status}=task.result!;
  const specs=standardSpecs(task);
  const unmatchedSpecs=new Set(rows.filter(row=>Object.values(row.channels).some(channel=>
    channel?.matches.some(m=>!m.specification?.trim()||m.specification.trim()==='待核对'))));
  const attention=rows.filter(r=>r.status!=='PASS'||unmatchedSpecs.has(r));
  const [onlyIssues,filter]=useState(attention.length>0);
  const [error,setError]=useState(''),[busy,setBusy]=useState(false);
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  const file=task.file_archive?.output?.files?.find(f=>f.name==='price-review.json');
  async function exportReport(){
    if(active.current||!download||!file||!file.file_id)return;
    const c=new AbortController();active.current=c;setBusy(true);setError('');
    try{
      const path='tasks/'+task.task_id+'/files/'+encodeURIComponent(file.file_id);
      const grant=await request(path+'/access-authorizations',c.signal,'{}');
      if(typeof grant?.authorization_id!=='string'||!grant.authorization_id)throw Error('未获得报告下载权限，请核对账号。');
      const response=await fetch('/api/p4/v1/'+path+'?'+new URLSearchParams({authorization_id:grant.authorization_id}),
        {credentials:'same-origin',cache:'no-store',redirect:'error',signal:AbortSignal.any([c.signal,AbortSignal.timeout(30000)])});
      if(!response.ok)throw Error('未能下载已归档报告，请核对文件访问权限。');
      const bytes=await response.arrayBuffer();
      const hash=await crypto.subtle.digest('SHA-256',bytes);
      const fingerprint=Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,'0')).join('');
      const data=JSON.parse(new TextDecoder().decode(bytes));
      if(fingerprint!==file.sha256||data.task_id!==task.task_id||data.standard_sha256!==task.standard_sha256||
        JSON.stringify(data.result,canonical)!==JSON.stringify(task.result,canonical))throw Error('原件与当前核价结果不符，请重新打开任务。');
      c.signal.throwIfAborted();
      const link=document.createElement('a');
      link.href=URL.createObjectURL(new Blob([priceTable(rows,specs)],{type:'text/csv;charset=utf-8'}));
      link.download='Rituals-核价明细-'+task.task_id.slice(-8)+'.csv';link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),1000);
    }catch(e){if(!c.signal.aborted){onDenied(e);setError(messageOf(e));}}
    finally{if(!c.signal.aborted){setBusy(false);active.current=null;}}
  }
  return <section className="ra-results">
    <div className="ra-head"><h3>核价结果 · {status==='PASS'?'售价一致':outcomes[status]}</h3>
      {download&&file&&<button className="quiet" disabled={busy} onClick={exportReport}>{busy?'正在导出…':'导出全部核价明细'}</button>}
    </div>
    {error&&<p role="alert">{error}</p>}
    <p>共 {rows.length} 款，{rows.filter(r=>r.status==='PASS').length} 款售价一致，{rows.filter(r=>r.status==='FAIL').length} 款价格不一致，{rows.filter(r=>r.status==='INCOMPLETE').length} 款售价待核对，{rows.filter(r=>r.status==='NOT_LIVE').length} 款未上架。原件和结果已归档。</p>
    {unmatchedSpecs.size>0&&<p>{unmatchedSpecs.size} 款商品的渠道规格待核对，请对照原文和商家后台确认。</p>}
    {attention.length>0&&<div className="dw-task-tabs">
      <button aria-pressed={onlyIssues} onClick={()=>filter(true)}>需处理 <span>{attention.length}</span></button>
      <button aria-pressed={!onlyIssues} onClick={()=>filter(false)}>全部商品 <span>{rows.length}</span></button>
    </div>}
    {(onlyIssues?attention:rows).map(row=><details key={row.code} open={onlyIssues||rows.length===1}>
      <summary><strong>{row.name}</strong> · {row.code} · 标准规格 {specs.get(row.code)||'待核对'} · 标准价 ¥{money(row.price_minor)} <b data-tone={row.status}>{row.status==='PASS'?'售价一致':outcomes[row.status]}</b></summary>
      {rowsFor(row).map((line,i)=><div className="ra-quote" key={i}>
        <div><strong>{line.channel}</strong><small>商品 {line.product} · 规格编号 {line.sku}</small><small>渠道规格 {line.spec}</small></div>
        <div>售价 {line.price==='待核对'?line.price:'¥'+line.price}<small>差额 {line.delta==='待核对'?line.delta:line.delta+' 元'}</small></div>
        <div><b data-tone={line.status}>{line.status==='PASS'?'售价一致':outcomes[line.status]}</b>
          {line.note&&<small>{line.note}</small>}
          {line.status==='FAIL'&&<small>请核对后台基础销售价</small>}</div>
      </div>)}
    </details>)}
  </section>;
}

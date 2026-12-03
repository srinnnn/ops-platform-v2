import React,{useEffect,useState} from 'react';
import {ApiError,coreRequest} from '../api/core';
import {dispatchDates,dispatchLabel,type DispatchSummary as Summary} from '../api/platformTasks';
import {brandName,type Brand} from '../workspace/catalog';

export default function DispatchSummary({brand,brands,range,start,end}:{brand:string;brands:Brand[];range:string;start:string;end:string}){
  const {from,to}=dispatchDates(range,start,end);
  const [data,setData]=useState<Summary|null>(null);
  const [error,setError]=useState('');
  const [application,setApplication]=useState('');
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    setData(null);setError('');setApplication('');
    if(!from||!to||from>to){setError('请选择有效的起止日期。');return;}
    const c=new AbortController();
    const q=new URLSearchParams({from,to});if(brand)q.set('brand_id',brand);
    coreRequest<Summary>('/admin/platform-task-summary?'+q,{signal:c.signal}).then(r=>{
      if(r.source!=='core_executions'||!Array.isArray(r.items)||!Number.isSafeInteger(r.total)) throw new Error();
      if(!c.signal.aborted)setData(r);
    }).catch(e=>{if(!c.signal.aborted)setError(e instanceof ApiError && [401,403].includes(e.status)?'当前账号无权查看派发统计。':'平台派发统计暂时无法读取。');});
    return ()=>c.abort();
  },[brand,from,to,retry]);
  const rows=(data?.items||[]).filter(r=>!application||r.application_id===application);
  return <section className="dw-surface station-panel"><h2>平台派发统计</h2>
    <p>按北京时间的创建日期统计有应用归属的派发记录。每个执行编号计一次，状态取当前值。</p>
    {error?<p role="alert">{error}</p>:!data?<p role="status">正在读取平台派发统计…</p>:<>
      <label>应用 <select value={application} onChange={e=>setApplication(e.target.value)}><option value="">全部应用</option>
        {Array.from(new Set(data.items.map(r=>r.application_id))).sort().map(id=><option key={id}>{id}</option>)}</select></label>
      <p>派发次数 <strong>{application?rows.reduce((n,r)=>n+r.count,0):data.total}</strong></p>
      {rows.length>0?<table><thead><tr><th>品牌</th><th>应用</th><th>派发状态</th><th>次数</th></tr></thead>
      <tbody>{rows.map(r=>{const b=brands.find(x=>x.brand_id===r.brand_id);return <tr key={JSON.stringify([r.brand_id,r.application_id,r.state])}>
        <td>{b?brandName(b):r.brand_id}</td><td>{r.application_id}</td><td>{dispatchLabel(r.state)}</td><td>{r.count}</td></tr>;})}</tbody></table>:<p>所选范围没有平台派发记录。</p>}
    </>}
    <button className="dw-button" onClick={()=>setRetry(value=>value+1)}>刷新派发统计</button>
  </section>;
}

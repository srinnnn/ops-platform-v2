import React,{useEffect,useState} from 'react';
import {ApiError,coreRequest} from '../api/core';
import {dispatchDates,dispatchLabel,isDispatchModule,type DispatchSummary as Summary} from '../api/platformTasks';
import {brandName,type Brand} from '../workspace/catalog';

export type DispatchSummaryView = {rows: Summary['items']; total: number | null; error: string; application?: string};

export type ApplicationFilter = {value:string; onChange:(id:string)=>void};

export default function DispatchSummary({brand,brands,range,start,end,restrictToBrands=false,showDetails=true,overview,applicationFilter}:{
  brand:string; brands:Brand[]; range:string; start:string; end:string; restrictToBrands?:boolean;
  applicationFilter?:ApplicationFilter;
  showDetails?:boolean;
  overview?: (summary: DispatchSummaryView) => React.ReactNode;
}){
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
      if(r.source!=='core_executions'||r.from!==from||r.to!==to||!Array.isArray(r.items)||
        r.items.some(row=>!row||(brand&&row.brand_id!==brand)||!Number.isSafeInteger(row.count)||row.count<=0)||
        !Number.isSafeInteger(r.total)||r.total!==r.items.reduce((sum,row)=>sum+row.count,0)) {
        throw new Error('Invalid platform dispatch summary');
      }
      if(!c.signal.aborted)setData({...r,items:r.items.map(row =>
        isDispatchModule(row.module_id) ? row : {...row,module_id:undefined})});
    }).catch(e=>{if(!c.signal.aborted)setError(e instanceof ApiError && [401,403].includes(e.status)?'当前账号无权查看派发统计。':'平台派发统计暂时无法读取。');});
    return ()=>c.abort();
  },[brand,from,to,retry]);
  const scoped=(data?.items||[]).filter(row=>!restrictToBrands||brands.some(item=>item.brand_id===row.brand_id));
  const applicationIds=Array.from(new Set(scoped.map(row=>row.application_id))).sort();
  // An application may have outcomes in a window without any new dispatches.
  const selectedApplication=applicationFilter?.value ?? (applicationIds.includes(application)?application:'');
  if(selectedApplication&&!applicationIds.includes(selectedApplication))applicationIds.push(selectedApplication);
  const rows=scoped.filter(row=>!selectedApplication||row.application_id===selectedApplication);
  const total=data && (selectedApplication || restrictToBrands ? rows.reduce((sum,row)=>sum+row.count,0) : data.total);
  const details=showDetails && <section className="dw-surface station-panel"><h2>平台派发统计</h2>
    <p>按北京时间的创建日期统计有应用归属的派发记录。每个执行编号计一次，状态取当前值。</p>
    {error?<p role="alert">{error}</p>:!data?<p role="status">正在读取平台派发统计…</p>:<>
      <label>应用 <select value={selectedApplication} onChange={e=>(applicationFilter?.onChange??setApplication)(e.target.value)}><option value="">全部应用</option>
        {applicationIds.map(id=><option key={id}>{id}</option>)}</select></label>
      <p>派发次数 <strong>{total}</strong></p>
      {rows.length>0?<table><thead><tr><th>品牌</th><th>应用</th><th>派发状态</th><th>次数</th></tr></thead>
      <tbody>{rows.map(r=>{const b=brands.find(x=>x.brand_id===r.brand_id);return <tr key={JSON.stringify([r.brand_id,r.application_id,r.module_id,r.state])}>
        <td>{b?brandName(b):r.brand_id}</td><td>{r.application_id}</td>
        <td>{dispatchLabel(r.state)}</td><td>{r.count}</td></tr>;})}</tbody></table>:<p>所选范围没有平台派发记录。</p>}
    </>}
    <button className="dw-button" onClick={()=>setRetry(value=>value+1)}>刷新派发统计</button>
  </section>;
  return overview ? <>{overview({rows,total,error,application:selectedApplication})}{showDetails&&<details className="cockpit-overview-dispatch">
    <summary>查看派发明细与应用筛选</summary>{details}</details>}</> : details;
}

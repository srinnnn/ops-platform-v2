import React,{useEffect,useState} from 'react';
import {coreRequest} from '../api/core';
import {formatDuration} from '../workspace/TaskTiming';
type Summary={source:string;execution_count:number;execution_avg_ms:number|null;delivery_count:number;delivery_avg_ms:number|null};
export default function EfficiencyTiming({brand,range,start,end}:{brand:string;range:string;start:string;end:string}){
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',dateStyle:'short'}).format(new Date());
  const to=range==='custom'?end:today,from=range==='custom'?start:new Date(Date.parse(today)-(range==='30d'?29:range==='7d'?6:0)*86400000).toISOString().slice(0,10);
  const [data,setData]=useState<Summary|null>(null),[message,setMessage]=useState('');
  useEffect(()=>{const c=new AbortController();setData(null);setMessage('');
    if(!from||!to||from>to){setMessage('请选择有效日期范围。');return;}
    const query=new URLSearchParams({from,to});if(brand)query.set('brand_id',brand);
    coreRequest<Summary>('/admin/execution-timing?'+query,{signal:c.signal}).then(s=>{if(!c.signal.aborted)setData(s);}).catch(()=>{if(!c.signal.aborted)setMessage('当前范围的耗时统计暂时无法读取。');});
    return ()=>c.abort();},[from,to,brand]);
  return <section className="dw-surface station-panel"><h2>自动化执行耗时</h2>{data?<><dl><div><dt>平均执行耗时</dt><dd>{formatDuration(data.execution_avg_ms)}</dd><small>{data.execution_count} 条有效记录</small></div><div><dt>平均交付用时</dt><dd>{formatDuration(data.delivery_avg_ms)}</dd><small>{data.delivery_count} 条有效记录</small></div></dl><p>统计来源 · {data.source}</p></>:<p>{message||'正在读取…'}</p>}</section>;
}

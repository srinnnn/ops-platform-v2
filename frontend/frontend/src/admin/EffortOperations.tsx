import React,{useEffect,useState} from 'react';
import {coreRequest} from '../api/core';
import {formatDuration} from '../workspace/TaskTiming';
import DetailDrawer from './DetailDrawer';

export type EffortOperation={
  operation_id:string;operation_name:string;brand_id:string;module_id:string;
  sample_count:number;manual_baseline_ms:number;human_intervention_ms:number;machine_total_ms:number|null;
};
type Sample={
  task_ref:string;baseline_version:string;execution_ref:string;result_ref:string;measurement_date:string;
  manual_baseline_ms:number;human_intervention_ms:number;machine_ms:number|null;
};
type SamplePage={items:Sample[];next_cursor:string|null};
const titles=['操作项目','品牌','业务域','人工基准','机器耗时','人工介入','单次节省','样本数'];
const duration=(value:number|null)=>value===null?'—':formatDuration(value);

function Samples({row,from,to}:{row:EffortOperation;from:string;to:string}){
  const [cursor,setCursor]=useState('');
  const [pages,setPages]=useState<Sample[]>([]);
  const [next,setNext]=useState<string|null>(null);
  const [phase,setPhase]=useState<'loading'|'ready'|'error'>('loading');
  useEffect(()=>{
    const controller=new AbortController();
    const query=new URLSearchParams({to,brand_id:row.brand_id,module_id:row.module_id,operation_id:row.operation_id});
    if(from) query.set('from',from);
    if(cursor) query.set('cursor',cursor);
    coreRequest<SamplePage>('/admin/effort-operation-samples?'+query,{signal:controller.signal}).then(page=>{
      if(controller.signal.aborted)return;
      setPages(prev=>cursor?[...prev,...page.items]:page.items);
      setNext(page.next_cursor);
      setPhase('ready');
    }).catch(()=>{if(!controller.signal.aborted)setPhase('error');});
    return ()=>controller.abort();
  },[row,from,to,cursor]);
  return <>
    <p>{row.brand_id} · {row.module_id} · {row.sample_count} 个样本</p>
    {pages.map(sample=><section key={sample.task_ref}><h3>{sample.task_ref}</h3><dl>
      <dt>统计日期</dt><dd>{sample.measurement_date}</dd>
      <dt>基准版本</dt><dd>{sample.baseline_version}</dd>
      <dt>人工基准</dt><dd>{duration(sample.manual_baseline_ms)}</dd>
      <dt>执行记录</dt><dd>{sample.execution_ref}</dd>
      <dt>机器耗时</dt><dd>{duration(sample.machine_ms)}</dd>
      <dt>人工介入</dt><dd>{duration(sample.human_intervention_ms)}</dd>
      <dt>结果证据</dt><dd>{sample.result_ref}</dd>
    </dl></section>)}
    {phase==='loading' && <p role="status">正在读取任务明细…</p>}
    {phase==='error' && <p role="alert">任务明细暂时无法读取。</p>}
    {phase==='ready' && !pages.length && <p>当前范围暂无可核验的任务明细。</p>}
    {phase==='ready' && next && <button type="button" onClick={()=>{setPhase('loading');setCursor(next);}}>查看更多</button>}
  </>;
}

export default function EffortOperations({rows,from,to}:{rows?:EffortOperation[];from:string;to:string}){
  const [detail,setDetail]=useState<{row:EffortOperation;trigger:HTMLButtonElement}|null>(null);
  return <>
    <div className="dw-surface station-table" role="region" aria-label="业务操作耗时明细" tabIndex={0}>
      <table aria-label="业务操作耗时明细"><thead><tr>
        {titles.map(label=><th key={label} scope="col">{label}</th>)}<th scope="col" aria-label="操作"/>
      </tr></thead><tbody>{rows?.length ? rows.map(row=>{
        const mean=(total:number|null)=>total===null?null:Math.round(total/row.sample_count);
        const saved=Math.round((row.manual_baseline_ms-row.human_intervention_ms)/row.sample_count);
        return <tr key={JSON.stringify([row.brand_id,row.module_id,row.operation_id])}>
          <td><strong>{row.operation_name}</strong></td><td>{row.brand_id}</td><td>{row.module_id}</td>
          <td>{duration(mean(row.manual_baseline_ms))}</td><td>{duration(mean(row.machine_total_ms))}</td>
          <td>{duration(mean(row.human_intervention_ms))}</td><td className="effort-saving"><strong>{saved<0?'增加 ':''}{duration(Math.abs(saved))}</strong></td>
          <td>{row.sample_count}</td><td><button className="effort-drill" type="button" onClick={e=>setDetail({row,trigger:e.currentTarget})}>下钻 →</button></td>
        </tr>;
      }):<tr><td colSpan={9}>暂无可核验的分操作耗时样本。</td></tr>}</tbody></table>
    </div>
    {detail && <DetailDrawer title={detail.row.operation_name} closeLabel="关闭操作明细" trigger={detail.trigger} onClose={()=>setDetail(null)}>
      <Samples row={detail.row} from={from} to={to}/>
    </DetailDrawer>}
  </>;
}

import React, {useEffect, useState} from 'react';
import {readDailyRuns, type DayRun} from '../api/dailyRuns';

const labels: Record<string,string> = {
  awaiting_inputs:'等待补传',awaiting_dictionary:'等待字段字典',awaiting_resume:'等待继续',
  queued:'排队中',running:'制作中',validating:'校验中',succeeded:'已完成',failed:'失败',cancelled:'已取消',
};
export default function DailyTaskList({path,historyFilter}: {path:string; historyFilter?: string}) {
  const [rows,setRows]=useState<DayRun[]|null>(null);
  const [error,setError]=useState(false);
  useEffect(()=>{
    const c=new AbortController();
    setRows(null);setError(false);
    readDailyRuns(path,c.signal).then(items=>{if(!c.signal.aborted)setRows(items);})
      .catch(()=>{if(!c.signal.aborted)setError(true);});
    return ()=>c.abort();
  },[path]);
  const items=(rows??[]).filter(row=>{
    if(!historyFilter) return true;
    if(historyFilter==='已完成')return row.state==='succeeded';
    if(historyFilter==='失败')return row.state==='failed';
    if(historyFilter==='结果待核实')return !Object.hasOwn(labels,row.state);
    return ['succeeded','failed','cancelled'].includes(row.state) || !Object.hasOwn(labels,row.state);
  });
  return <section aria-label="我的碧柔日报"><div className="dw-section-head"><h2>我的碧柔日报</h2><a className="dw-text-link" href={path}>打开日报 →</a></div>
    <div className="dw-surface">{items.length ? <ul className="dw-task-list">{items.map(item=><li key={item.job_id}>
      <a className="dw-task-row" href={path+'#run-'+encodeURIComponent(item.job_id)}>
        <span className="dw-task-text"><strong>{item.report_date} 日报</strong><small>{item.job_id}</small></span>
        <span className="dw-task-state">{labels[item.state]??'结果待核实'}</span><span className="dw-row-button">查看记录</span>
      </a></li>)}</ul> : <p className="dw-empty" role={error?'alert':'status'}>
      {error?'日报任务暂时无法读取。':rows===null?'正在读取日报任务…':'当前范围没有符合条件的日报任务。'}</p>}</div></section>;
}

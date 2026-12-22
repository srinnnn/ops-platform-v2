import React from 'react';
import {type OutcomeScope,useBusinessOutcomes} from '../api/businessOutcomes';
import BusinessExceptions from './BusinessExceptions';
import BusinessOutcomeTrend from './BusinessOutcomeTrend';

const modules=['P1','P2','P3','P4'];
const metrics={total:'任务量',completed:'已完成',pending:'待执行',failed:'失败',unknown:'UNKNOWN'} as const;
export default function BusinessDetailFacts({scope,moduleId=''}:{scope?:OutcomeScope;moduleId?:string}) {
  const result=useBusinessOutcomes(scope);
  const detail=result?.data?.domains.find(row=>row.module_id===moduleId);
  const coverage={COMPLETE:'完整覆盖',PARTIAL:'部分覆盖',NOT_CONNECTED:'未接入',UNKNOWN:'待核实'} as const;
  const units={COUNT:'',PERCENT:'%',MS:' 毫秒'} as const;
  const measures=detail?.metrics;
  const available=detail?.metrics_state==='AVAILABLE' && Array.isArray(measures) &&
    measures.every(metric=>metric && typeof metric.label==='string' && typeof metric.metric_id==='string' &&
      Object.hasOwn(units,metric.unit) && (metric.value===null || Number.isFinite(metric.value)));
  return <>
    <h3>业务趋势</h3>
    <BusinessOutcomeTrend scope={scope} application={scope?.application} moduleId={moduleId}/>
    <h3>{moduleId?'业务任务状态':'P1–P4 分布'}</h3>
    {result?.error && <p role="status">{result.error}</p>}
    <div className="station-table"><table aria-label={moduleId?'业务任务状态':'P1–P4 分布'}><thead><tr><th>业务域</th>
      {Object.values(metrics).map(label=><th key={label}>{label}</th>)}<th>数据覆盖</th>
    </tr></thead><tbody>{(moduleId?[moduleId]:modules).map(id=>{
      const row=result?.data?.domains.find(item=>item.module_id===id);
      return <tr key={id}><th scope="row">{id}</th>
        {(Object.keys(metrics) as Array<keyof typeof metrics>).map(k=><td key={k}>{row?.[k]??'—'}</td>)}
        <td>{row?.state==='PARTIAL'?'部分覆盖':row?.state==='AVAILABLE'?'已接入':row?.state==='NOT_CONNECTED'?'未覆盖':'待核实'}</td></tr>;
    })}</tbody></table></div>
    {moduleId && <>
      <h3>业务专项指标</h3>
      {available && measures.length ? <dl>{measures.map(metric=><div key={metric.metric_id}>
        <dt>{metric.label}</dt><dd>{metric.value===null?'待核实':metric.value+units[metric.unit]}</dd></div>)}</dl>
        : <p>{available?'当前范围没有专项指标':detail?.metrics_state==='UNAVAILABLE'?'专项指标暂不可用':'暂无已核实的专项指标'}</p>}
      <h3>事件覆盖</h3><p>{detail?.event_coverage?coverage[detail.event_coverage]??'待核实':'待核实'}</p>
    </>}
    <h3>异常明细</h3>
    <BusinessExceptions scope={scope} moduleId={moduleId}/>
  </>;
}

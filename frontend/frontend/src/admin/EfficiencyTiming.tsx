import React,{useContext,useEffect,useState} from 'react';
import {coreRequest} from '../api/core';
import {dispatchDates} from '../api/platformTasks';
import {formatDuration} from '../workspace/TaskTiming';
import {EffortContributions, EffortTrend, type EffortWeek, type EffortDomain} from './EffortBreakdown';
import EffortOperations, {type EffortOperation} from './EffortOperations';
import {CockpitRefreshContext} from './CockpitRefreshContext';
import {coverageLabel,validCoverage,validProjection,type ManagementCoverage,type Projection} from '../api/managementCoverage';
import './efficiency.css';

type Coverage = 'AVAILABLE'|'NO_DATA'|'NOT_CONNECTED';
type HumanEffort = {state:Coverage|'UNAVAILABLE';manual_baseline_ms:number|null;human_intervention_ms:number|null;
  operations?:EffortOperation[];weekly?:EffortWeek[];by_module?:EffortDomain[];saved_ms:number|null;savings_ratio:number|null;sample_count:number|null;};
type Summary=Projection & {coverage:ManagementCoverage;from:string;to:string;brand_id:string;module_id:string;application_id:string;execution_count:number;execution_avg_ms:number|null;execution_total_ms?:number|null;delivery_count:number;delivery_avg_ms:number|null;
  timing_state?:Coverage;human_effort?:HumanEffort;};

function isMeasuredHumanEffort(human?: HumanEffort) {
  if (human?.state !== 'AVAILABLE') return false;
  const {sample_count: count, manual_baseline_ms: baseline, human_intervention_ms: intervention, saved_ms: saved} = human;
  if (count === null || !Number.isSafeInteger(count) || count <= 0 ||
      baseline === null || !Number.isSafeInteger(baseline) || baseline < 0 ||
      intervention === null || !Number.isSafeInteger(intervention) || intervention < 0 ||
      saved !== baseline - intervention) return false;
  return human.savings_ratio === (baseline > 0 ? saved / baseline : null);
}

type TimingScope={brand:string;moduleId:string;range:string;start:string;end:string};
export default function EfficiencyTiming(props:TimingScope){
  return <ScopedTiming key={JSON.stringify([props.brand,props.moduleId,props.range,props.start,props.end])} {...props}/>;
}
function ScopedTiming({brand,moduleId,range,start,end}:TimingScope){
  const refreshEpoch=useContext(CockpitRefreshContext);
  const {from,to}=dispatchDates(range,start,end);
  const [data,setData]=useState<Summary|null>(null),[message,setMessage]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    setMessage('');
    if(!to||(range!=='all'&&(!from||from>to))){
      setMessage('请选择有效日期范围。');
      return;
    }
    const query=new URLSearchParams({to,date_basis:'task_created'});
    if(range!=='all')query.set('from',from);
    if(brand)query.set('brand_id',brand);
    if(moduleId)query.set('module_id',moduleId);
    coreRequest<Summary>('/admin/execution-timing?'+query,{signal:controller.signal}).then(summary=>{
      if (!validProjection(summary,'task_created') || !validCoverage(summary.coverage,'task_created',brand,'',moduleId) ||
          summary.from!==(range==='all'?'':from)||summary.to!==to||summary.brand_id!==brand||summary.module_id!==moduleId||summary.application_id!=='' ||
          !['AVAILABLE','NO_DATA','NOT_CONNECTED'].includes(summary.timing_state??'') ||
          (summary.timing_state==='NOT_CONNECTED')!==(summary.coverage.state==='NOT_CONNECTED') ||
          !Number.isSafeInteger(summary.execution_count)||summary.execution_count<0||
          (summary.timing_state==='AVAILABLE')!==(summary.execution_count>0)||
          (summary.execution_count===0 ? summary.execution_avg_ms!==null : !Number.isFinite(summary.execution_avg_ms)||summary.execution_avg_ms!<0))
        throw new Error('Invalid timing scope');
      if(!controller.signal.aborted)setData(summary);
    }).catch(()=>{
      if(!controller.signal.aborted){setData(null);setMessage('当前范围的耗时统计暂时无法读取。');}
    });
    return ()=>controller.abort();
  },[from,to,range,brand,moduleId,refreshEpoch]);

  const executionTotal=data?.execution_total_ms;
  const hasExecutionTotal=typeof executionTotal==='number' && Number.isSafeInteger(executionTotal) &&
    executionTotal>=0 && (data?.execution_count??0)>0;
  const human=data?.human_effort;
  const measuredHuman=isMeasuredHumanEffort(human)?human:undefined;
  const sampleCount=human?.state==='NO_DATA' && human.sample_count===0 ? 0 : measuredHuman?.sample_count;
  const saved=measuredHuman?.saved_ms;
  function sampleMean(total?:number|null) {
    return typeof total==='number' && typeof sampleCount==='number' && sampleCount>0 ? Math.round(total/sampleCount) : null;
  }
  const machineMean=data?.execution_avg_ms;
  const machineCount=data?.execution_count??0;
  const timingRows=[
    {measure:'baseline',label:'人工基准耗时',value:sampleMean(measuredHuman?.manual_baseline_ms)},
    {measure:'machine',label:'采集耗时',value:typeof machineMean==='number' && Number.isFinite(machineMean) &&
      machineMean>=0 && machineCount>0 ? machineMean : null},
    {measure:'intervention',label:'自动化后人工介入',value:sampleMean(measuredHuman?.human_intervention_ms)},
  ];
  const timingScale=Math.max(1,...timingRows.map(row=>row.value??0));
  return <div className="efficiency-report">
    {!data && <p role={message?'alert':'status'}>{message||'正在读取…'}</p>}
    <div className="dw-section-head"><h2>提效总览</h2></div>
    <div className="efficiency-pair">
      <section className="dw-surface station-panel"><h2>累计节省人工工时</h2>
        <p>{human?.state==='NOT_CONNECTED' ? '人工工时未接入。' :
          human?.state==='NO_DATA' ? '所选时段无人工工时样本。' :
          human?.state==='UNAVAILABLE' ? '人工工时来源暂不可用。' :
          measuredHuman ? '依据同等工作量的人工基准和实际介入时间统计。' : '暂未核实人工工时。'}</p>
        <dl>
          <div><dt>累计节省人工时间</dt><dd>{typeof saved==='number' && Number.isFinite(saved) && saved<0
            ? '增加 '+formatDuration(-saved) : formatDuration(saved??null)}</dd></div>
          <div><dt>纳入统计的任务</dt><dd>{sampleCount??'—'}</dd></div>
          <div><dt>人工基准总耗时</dt><dd>{formatDuration(measuredHuman?.manual_baseline_ms??null)}</dd></div>
          <div><dt>采集耗时</dt><dd>{hasExecutionTotal?formatDuration(executionTotal):'—'}</dd></div>
          <div><dt>自动化后人工介入</dt><dd>{formatDuration(measuredHuman?.human_intervention_ms??null)}</dd></div>
          <div><dt>人工投入降低</dt><dd>{typeof measuredHuman?.savings_ratio==='number' && Number.isFinite(measuredHuman.savings_ratio)
            ? new Intl.NumberFormat('zh-CN',{style:'percent',maximumFractionDigits:2}).format(measuredHuman.savings_ratio) : '—'}</dd></div>
        </dl>
      </section>
      <section className="dw-surface station-panel" aria-labelledby="efficiency-timing-average">
        <header className="dw-section-head efficiency-average-heading"><h2 id="efficiency-timing-average">单次任务耗时对比</h2>
          <span>按任务创建日统计{data?' · '+coverageLabel(data.coverage):''}</span>
        </header>
        {data?.timing_state==='NOT_CONNECTED' && <p>所选范围未接入可信耗时数据。</p>}
        {data?.timing_state==='NO_DATA' && <p>所选时段无有效耗时样本。</p>}
        <dl className="efficiency-duration-bars">
          {timingRows.map(({measure,label,value})=><div key={measure} data-measure={measure}>
            <dt>{label}</dt><dd className="efficiency-duration-value">{formatDuration(value)}</dd>
            <dd className="efficiency-duration-track" aria-hidden="true">
              {value!==null && <span style={{width:(value/timingScale)*100+'%'}}/>}
            </dd>
            {measure==='machine' && value!==null && <dd className="efficiency-duration-count">{machineCount} 条有效记录</dd>}
          </div>)}
        </dl>
        <dl>
          <div><dt>平均交付用时</dt><dd>{formatDuration(data?.delivery_avg_ms??null)}</dd>
            {data && data.delivery_count>0 && <small>{data.delivery_count} 条有效记录</small>}</div>
        </dl>
        <p>节省人工工时按人工基准减去实际人工介入计算。采集耗时和交付用时单独统计。</p>
      </section>
    </div>
    <div className="efficiency-pair">
      <section className="dw-surface station-panel"><h2>累计节省工时趋势</h2><EffortTrend weeks={measuredHuman?.weekly} count={sampleCount??0} saved={saved??0}/></section>
      <section className="dw-surface station-panel"><h2>提效贡献</h2><EffortContributions groups={measuredHuman?.by_module} moduleId={moduleId} count={sampleCount??0} saved={saved??0}/></section>
    </div>
    <div className="dw-section-head"><h2>业务操作耗时对比</h2></div>
    <EffortOperations rows={measuredHuman?.operations} from={range==='all'?'':from} to={to}/>
  </div>;
}

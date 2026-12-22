import {CockpitRefreshContext} from './CockpitRefreshContext';
import React,{useContext,useEffect,useState} from 'react';
import {coreRequest,ApiError} from '../api/core';
import type {OutcomeScope} from '../api/businessOutcomes';
import './business-outcome-trend.css';

import {coverageLabel,validCoverage,validProjection,type ManagementCoverage,type Projection} from '../api/managementCoverage';
const series = ['completed','failed','unknown'] as const;
const labels = {completed:'已完成',failed:'失败',unknown:'UNKNOWN'};
type Day=Record<typeof series[number],number|null> & {date:string;state:'AVAILABLE'|'NOT_CONNECTED'};
type Snapshot=Projection & {coverage:ManagementCoverage;from:string;to:string;brand_id:string;application_id:string;module_id:string;items:Day[]};
const dayMs=86400000;
function describe(row:Day) {
  return row.date+' '+(row.state==='AVAILABLE'?series.map(key=>labels[key]+' '+row[key]).join('，'):
    row.state==='NOT_CONNECTED'?'未覆盖':'暂不可用');
}

function TrendPlot({rows}:{rows:Day[]}) {
  const peak=rows.reduce((max,row)=>Math.max(max,...series.map(key=>row[key]??0)),0);
  const step=Math.max(1,Math.ceil(peak/4));
  const x=(i:number)=>rows.length===1?320:40+560*i/(rows.length-1);
  const y=(value:number)=>154-128*value/(step*4);
  return <div className="business-outcome-chart">
    <div className="outcome-key">{series.map(key=><span key={key} data-series={key}>{labels[key]}</span>)}</div>
    <svg viewBox="0 0 620 190" role="img" aria-label="业务运行趋势图">
      <desc>{rows.map(describe).join('；')}</desc>
      {[0,1,2,3,4].map(i=><g key={i}><path className="outcome-grid" d={`M38 ${y(step*i)}H606`}/>
        <text x="35" y={y(step*i)+3} textAnchor="end">{step*i}</text></g>)}
      {series.map(key=><g key={key} data-color={key}>
        <path data-series={key} d={rows.map((row,i)=>row.state!=='AVAILABLE'?'':(i>0&&rows[i-1].state==='AVAILABLE'?'L':'M')+x(i)+' '+y(row[key]!)).join(' ')}/>
        {rows.map((row,i)=>row.state==='AVAILABLE' && <circle key={row.date} cx={x(i)} cy={y(row[key]!)} r="2"><title>{describe(row)}</title></circle>)}
      </g>)}
      {rows.map((row,i)=>(i===0||i===rows.length-1||(i%Math.ceil(rows.length/7)===0 && x(rows.length-1)-x(i)>55))&&
        <text key={row.date} x={x(i)} y="178" textAnchor="middle">{row.date.slice(5)}</text>)}
    </svg>
  </div>;
}
export default function BusinessOutcomeTrend({scope,application='',moduleId='',emptyText='未接入可按完成时间统计的业务终态数据。'}:{
  scope?:OutcomeScope;application?:string;moduleId?:string;emptyText?:string;
}){
  const {from='',to='',brand=''}=scope??{};
  const refreshEpoch = useContext(CockpitRefreshContext);
  const query=new URLSearchParams({from,to,date_basis:'business_completed'});
  if(brand)query.set('brand_id',brand);
  if(application)query.set('application_id',application);
  if(moduleId)query.set('module_id',moduleId);
  const key=scope?query.toString():'';
  const length=1+(Date.parse(to)-Date.parse(from))/dayMs;
  const valid=Number.isInteger(length)&&length>=1&&length<=90;
  const [result,setResult]=useState<{key:string;rows?:Day[];coverage?:ManagementCoverage;error?:string}>();
  useEffect(()=>{
    if(!key||!valid)return;
    const controller=new AbortController();
    coreRequest<Snapshot>('/admin/business-outcome-trend?'+key,{signal:controller.signal}).then(data=>{
      if(controller.signal.aborted)return;
      if(!validProjection(data,'business_completed')||!validCoverage(data.coverage,'business_completed',brand,application,moduleId)||data.from!==from||data.to!==to||data.brand_id!==brand||data.application_id!==application||data.module_id!==moduleId||
        !Array.isArray(data.items)||data.items.length!==length||!data.items.every((row,i)=>
          row?.state===(data.coverage.state==='NOT_CONNECTED'?'NOT_CONNECTED':'AVAILABLE') &&
          row.date===new Date(Date.parse(from)+i*dayMs).toISOString().slice(0,10) &&
          (row.state==='AVAILABLE'?series.every(k=>Number.isSafeInteger(row[k])&&row[k]!>=0):
           row.state==='NOT_CONNECTED'&&series.every(k=>row[k]===null))))throw new Error('Invalid daily outcome scope');
      setResult({key,rows:data.items,coverage:data.coverage});
    }).catch(error=>{if(!controller.signal.aborted)setResult({key,error:error instanceof ApiError&&[401,403].includes(error.status)?
      '当前账号无权查看业务趋势。':'业务趋势暂时无法读取。'});});
    return ()=>controller.abort();
  },[key,valid,from,to,brand,application,moduleId,length,refreshEpoch]);
  const current=result?.key===key?result:undefined;
  if(current?.rows?.some(row=>row.state==='AVAILABLE'))return <><p>按业务完成日统计 · {coverageLabel(current.coverage)}</p><TrendPlot rows={current.rows}/></>;
  return <div className="overview-trend-empty"><p>{!key?emptyText:!valid?'请选择不超过 90 天的有效日期范围。':
    current?.error??(!current?'正在读取业务趋势…':emptyText)}</p></div>;
}

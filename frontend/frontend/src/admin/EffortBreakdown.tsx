import React from 'react';
import {formatDuration} from '../workspace/TaskTiming';

export type EffortGroup = {sample_count:number; saved_ms:number};
export type EffortWeek = EffortGroup & {week_start:string; cumulative_saved_ms:number};
export type EffortDomain = EffortGroup & {module_id:string};

const domains = {P1:'数据工作台',P2:'素材工作台',P3:'配置工作台',P4:'复查工作台'};
const weekMS = 7 * 86400000;
const signedTime = (ms:number) => (ms < 0 ? '增加 ' : '') + formatDuration(Math.abs(ms));

function coversTotal(rows: EffortGroup[], count:number, saved:number) {
  return rows.length > 0 && rows.every(row=>row && Number.isSafeInteger(row.sample_count) && row.sample_count>0 &&
    Number.isSafeInteger(row.saved_ms)) && rows.reduce((n,row)=>n+row.sample_count,0)===count &&
    rows.reduce((n,row)=>n+row.saved_ms,0)===saved;
}

export function EffortTrend({weeks,count,saved}:{weeks?:EffortWeek[];count:number;saved:number}) {
  if (!Array.isArray(weeks) || !coversTotal(weeks,count,saved)) return <p>暂无可核验的按周人工工时趋势。</p>;
  let cumulative = 0;
  let previous = -Infinity;
  const valid = weeks.every(row=>{
    const time=Date.parse(row.week_start);
    cumulative+=row.saved_ms;
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0,10)!==row.week_start ||
        new Date(time).getUTCDay()!==1 || time<=previous || cumulative!==row.cumulative_saved_ms) return false;
    previous=time;
    return true;
  });
  if (!valid) return <p>暂无可核验的按周人工工时趋势。</p>;
  const first=Date.parse(weeks[0].week_start), last=Date.parse(weeks[weeks.length-1].week_start);
  const min=weeks.reduce((n,w)=>Math.min(n,w.cumulative_saved_ms),0);
  const max=weeks.reduce((n,w)=>Math.max(n,w.cumulative_saved_ms),0);
  const dots=weeks.map(w=>({
    x:last===first?320:40+560*(Date.parse(w.week_start)-first)/(last-first),
    y:max===min?145:145-120*(w.cumulative_saved_ms-min)/(max-min),
  }));
  const path=dots.map((p,i)=>(i && Date.parse(weeks[i].week_start)-Date.parse(weeks[i-1].week_start)===weekMS?'L':'M')+p.x+' '+p.y).join(' ');
  let lastLabel=-Infinity;
  return <div className="effort-chart">
    <div className="effort-legend"><i/>累计节省人工小时</div>
    <svg viewBox="0 0 620 190" role="img" aria-label="累计节省人工工时趋势">
      <desc>{weeks.map(w=>w.week_start+' 当周累计 '+signedTime(w.cumulative_saved_ms)).join('，')}</desc>
      <path className="effort-gridline" d="M38 25H606 M38 65H606 M38 105H606 M38 145H606"/>
      <path className="effort-line" d={path}/>
      {dots.map(({x,y},i)=>{
        const label=x-lastLabel>=78 && (i===weeks.length-1 || x<=522);
        if(label) lastLabel=x;
        return <g key={weeks[i].week_start}><circle cx={x} cy={y} r="3"><title>{weeks[i].week_start+' · '+signedTime(weeks[i].cumulative_saved_ms)}</title></circle>
          {label && <text x={x} y="174" textAnchor="middle">{weeks[i].week_start}</text>}</g>;
      })}
    </svg>
  </div>;
}

export function EffortContributions({groups,count,saved,moduleId}:{groups?:EffortDomain[];count:number;saved:number;moduleId:string}) {
  if (!Array.isArray(groups) || !coversTotal(groups,count,saved) ||
      !groups.every(row=>Object.hasOwn(domains,row.module_id) && (!moduleId || row.module_id===moduleId)) ||
      new Set(groups.map(row=>row.module_id)).size!==groups.length) return <p>暂无可核验的分业务域人工工时明细。</p>;
  return <div className="effort-domains">{Object.entries(domains).map(([id,name])=>{
    const row=groups.find(group=>group.module_id===id);
    return <div key={id}><span>{id}</span><div><strong>{name}</strong><small>{moduleId && moduleId!==id ? '—' : (row?.sample_count??0)+' 个样本'}</small></div>
      <b>{row?signedTime(row.saved_ms):'—'}</b></div>;
  })}</div>;
}

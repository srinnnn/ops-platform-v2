import React, { useId, useState } from 'react';
import UiIcon from '../ui/UiIcon.jsx';

type Counts = {
  audit_event_count: number | null;
  audited_employee_count: number | null;
  failed_audit_event_count: number | null;
};
export type AuditSummary = {
  date: string;
  timezone: 'Asia/Shanghai';
  window_start: string;
  window_end: string;
  as_of: string;
  coverage: { source: 'CORE_STORED_AUDIT'; employee_scope: 'VERIFIED_BUSINESS_ACTORS' | 'UNVERIFIED'; complete: boolean };
  unknown_operations?:{state:'AVAILABLE'|'NOT_CONNECTED'|'UNATTRIBUTABLE';time_basis:'CURRENT';count:number|null;as_of:string};
  totals: Counts & { management_event_count?: number; permission_change_event_count?: number };
  hourly: (Counts & { start_at: string; is_partial: boolean })[];
};

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'medium',
});
const hourFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function auditSeries(hourly: AuditSummary['hourly'], metric: keyof Counts) {
  const peak = Math.max(1,...hourly.map(bucket => bucket[metric] ?? 0));
  return hourly.map((bucket,hour) => {
    const value = bucket[metric];
    return value === null ? '' : `${hourly[hour-1]?.[metric] == null ? 'M' : 'L'} ${14 + hour * 572 / 23} ${116 - value * 96 / peak}`;
  }).join(' ');
}

export default function AuditTrend({ summary }: { summary: AuditSummary }) {
  const id = useId();
  const [inspection,setInspection] = useState<number | null>(null);
  const latest = summary.hourly.reduce((last,bucket,index)=>bucket.audit_event_count === null ? last : index,-1);
  const hour = inspection ?? Math.max(0,latest);
  const inspected = summary.hourly[hour];
  const peak = 4 * Math.ceil(Math.max(1, ...summary.hourly.map(bucket => bucket.audit_event_count ?? 0)) / 4);
  const points = summary.hourly.flatMap((bucket, hour) => bucket.audit_event_count === null ? [] : [
    [14 + hour * 572 / 23, 116 - bucket.audit_event_count * 96 / peak],
  ]);
  const line = points.map(([x, y], index) => `${index ? 'L' : 'M'} ${x} ${y}`).join(' ');
  const readout = `${hourFormat.format(new Date(inspected.start_at))} · ${inspected.audit_event_count === null ?
    '尚未开始' : `审计 ${inspected.audit_event_count} 条，失败 ${inspected.failed_audit_event_count ?? '暂不可统计'} 条`}`;

  return <section className="audit-overview" aria-labelledby={id}>
    <dl className="audit-metrics">
      {([
        ['audit_event_count','审计事件数','chart'],
        ['audited_employee_count','有业务审计记录的员工数','brands'],
        ['failed_audit_event_count','失败审计事件数','clock']
      ] as const).map(([key,label,icon]) => <div className="audit-metric" key={key}>
        <dt><span className="audit-metric-icon"><UiIcon name={icon}/></span>{label}</dt>
        <dd>{summary.totals[key] ?? '暂不可统计'}
          {summary.totals[key] !== null && summary.hourly.filter(bucket=>bucket[key] !== null).length > 1 &&
            <svg className="audit-metric-sparkline" viewBox="0 0 600 130" preserveAspectRatio="none" aria-hidden="true"><path d={auditSeries(summary.hourly,key)}/></svg>}
        </dd>
      </div>)}
    </dl>
    <div className="space-audit-trend">
    <h3 id={id}>{summary.date} 审计趋势</h3>
    <p>北京时间 · 查询时间 <time dateTime={summary.as_of}>{timeFormat.format(new Date(summary.as_of))}</time></p>
    {!summary.coverage.complete && <p>仅包含 Core 已持久化审计记录。</p>}
    <figure>
      <div className="audit-chart">
      <div className="audit-axis" aria-hidden="true">{[peak,peak * .75,peak / 2,peak / 4,0].map(value=><span key={value}>{value}</span>)}</div>
      <svg viewBox="0 0 600 130" preserveAspectRatio="none" aria-hidden="true"
        onPointerMove={event=>{
          if(event.pointerType !== 'mouse') return;
          const rect=event.currentTarget.getBoundingClientRect();
          setInspection(Math.max(0,Math.min(23,Math.round(((event.clientX-rect.left)/rect.width*600-14)*23/572))));
        }}>
        <defs><linearGradient id={`${id}-area`} x2="0" y2="1"><stop stopColor="#4e86cf" stopOpacity=".26"/><stop offset="1" stopColor="#4e86cf" stopOpacity=".03"/></linearGradient></defs>
        <path className="space-trend-grid" d="M14 20H586 M14 44H586 M14 68H586 M14 92H586 M14 116H586"/>
        <path className="audit-chart-cursor" d={`M${14+hour*572/23} 20V116`}/>
        {points.length > 0 && <>
          <path fill={`url(#${id}-area)`} d={`${line} L ${points.at(-1)?.[0]} 116 L 14 116 Z`}/>
          <path key={line} className="space-trend-line" pathLength="1" d={line}/>
          {points.length === 1 && <circle cx={points[0][0]} cy={points[0][1]} r="3" fill="#9df4da"/>}
        </>}
      </svg>
      </div>
      <figcaption aria-hidden="true"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>23:00</span></figcaption>
      <div className="audit-hour-control">
        <output id={`${id}-value`} htmlFor={`${id}-hour`}>{readout}</output>
        <input id={`${id}-hour`} type="range" min={0} max={23} value={hour} aria-label="查看某一小时的审计记录"
          aria-valuetext={readout} onChange={event=>setInspection(event.target.valueAsNumber)}/>
      </div>
      <details><summary>查看每小时统计</summary><ul>{summary.hourly.map(bucket => <li key={bucket.start_at}>
        {hourFormat.format(new Date(bucket.start_at))} · {bucket.audit_event_count === null ? '尚未开始' :
          `审计 ${bucket.audit_event_count} 条，失败 ${bucket.failed_audit_event_count} 条，员工 ${bucket.audited_employee_count ?? '暂不可统计'}`}
        {bucket.is_partial && '（本小时统计中）'}
      </li>)}</ul></details>
    </figure>
    <p>页面访问量、在线人数及任务成功率待接入。</p>
    </div>
  </section>;
}

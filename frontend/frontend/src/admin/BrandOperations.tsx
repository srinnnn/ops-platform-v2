import {keepDialogTabFocus} from '../ui/dialogFocus';
import React, {useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {dispatchLabel} from '../api/platformTasks';
import {brandName, type Brand} from '../workspace/catalog';
import type {DispatchSummaryView} from './DispatchSummary';
import {partialActivityLabel,useEmployeeActivity} from '../api/employeeActivity';
import {useBrandOutcomes} from '../api/brandOutcomes';
import BusinessDetailFacts from './BusinessDetailFacts';
import {completionRate,type OutcomeScope} from '../api/businessOutcomes';
import './brand-operations.css';

type BrandOperationsProps = {
  scope?:{from:string;to:string};
  application?:string;
  summary: DispatchSummaryView;
  brands: Brand[];
  filters: React.ReactNode;
  scopeLabel: string;
  activeBrandCount: number | null;
  businessLink: (brandId: string) => string;
};
const format = new Intl.NumberFormat('zh-CN');
const statusNames: Record<string, string> = {ACTIVE:'有效', INACTIVE:'停用'};
const stationLink = (id: string) => '/workspace?' + new URLSearchParams({brand_id:id});
const brandMetrics = ['任务量','完成率','失败','UNKNOWN','活跃员工'] as const;

function BrandDetail({brand, scope, rows, known, businessLink, trigger, fallback, onClose}: {
  scope?:OutcomeScope; brand: Brand; rows: DispatchSummaryView['rows']; known: boolean; businessLink: string; trigger: HTMLElement;
  fallback: React.RefObject<HTMLElement|null>; onClose: () => void;
}) {
  const id = useId();
  const modal = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    title.current?.focus();
    return () => {
      if (dialog.open) dialog.close();
      if (trigger.isConnected) trigger.focus();
      else fallback.current?.focus();
    };
  },[fallback,trigger]);
  return <dialog onKeyDown={keepDialogTabFocus} ref={modal} className="brand-ops-drawer" aria-labelledby={id}
    onCancel={event => {event.preventDefault(); onClose();}}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const {left,top,right,bottom} = event.currentTarget.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onClose();
    }}>
    <header><h2 id={id} ref={title} tabIndex={-1}>品牌详情 · {brandName(brand)}</h2>
      <button className="dw-button" type="button" onClick={onClose}>关闭</button></header>
    <p>{statusNames[brand.status] ?? '状态待核实'}</p>
    <BusinessDetailFacts scope={scope}/>
    <h3>应用派发状态</h3>
    {known && <p>平台派发次数 <strong>{format.format(rows.reduce((total,row)=>total+row.count,0))}</strong></p>}
    {!known ? <p>暂无可核实的派发数据。</p> : rows.length === 0 ? <p>所选范围没有平台派发记录。</p>
      : <div className="brand-ops-table"><table aria-label="当前品牌的应用派发状态"><thead><tr>
        <th scope="col">应用编号</th><th scope="col">业务域</th><th scope="col">派发状态</th><th scope="col">次数</th>
      </tr></thead><tbody>{rows.map(row => <tr key={JSON.stringify([row.application_id,row.module_id,row.state])}>
        <td>{row.application_id}</td><td>{row.module_id??'未识别'}</td><td>{dispatchLabel(row.state)}</td><td>{format.format(row.count)}</td>
      </tr>)}</tbody></table></div>}
    <footer><Link to={businessLink}>查看业务运行 →</Link><Link to={stationLink(brand.brand_id)}>进入工作站</Link></footer>
  </dialog>;
}

export default function BrandOperations({summary, scope, application, brands, filters, scopeLabel, activeBrandCount, businessLink}: BrandOperationsProps) {
  const [detail, setDetail] = useState<{id:string; trigger:HTMLElement}|null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const ids=brands.map(b=>b.brand_id);
  const outcomes=useBrandOutcomes(ids,scope,application);
  const activity=useEmployeeActivity(ids,scope,application);
  const covered=brands.filter(b=>activity?.rows?.get(b.brand_id)?.state==='AVAILABLE').length;
  const activityCoverage=brands.some(b=>activity?.rows?.get(b.brand_id)?.state==='PARTIAL') ? partialActivityLabel : covered ? covered+' / '+brands.length+' 个品牌' :
    activity?.error ?? (brands.some(b=>activity?.rows?.get(b.brand_id)?.state==='UNAVAILABLE')?'暂不可用':scope && brands.length && !activity?'正在读取…':'未接入');
  const observed=brands.flatMap(brand=>{
    const row=outcomes?.rows?.get(brand.brand_id);
    return row && (row.state==='AVAILABLE' || row.state==='PARTIAL') && row.total!==null && row.completed!==null ?
      [{id:brand.brand_id,name:brandName(brand),total:row.total,completed:row.completed}] : [];
  });
  const waiting=scope && !outcomes && brands.length>0;
  const partial=brands.some(b=>outcomes?.rows?.get(b.brand_id)?.state==='PARTIAL');
  const coverage=partial ? '部分覆盖，仅统计已接入业务' : observed.length ? observed.length+' / '+brands.length+' 个品牌' :
    outcomes?.error ? '暂不可用' : waiting ? '正在读取…' : '未接入';
  const largest=observed.reduce((maximum,row)=>Math.max(maximum,row.total),1);
  const selection = detail && brands.find(brand => brand.brand_id === detail.id);
  const known = summary.total !== null && !summary.error;
  useEffect(() => {if (detail && !selection) setDetail(null);}, [detail,selection]);
  return <section className="brand-operations" aria-label="品牌运营对比">
    <header className="brand-ops-heading"><h2 ref={heading} tabIndex={-1}>品牌运营对比</h2><span>当前筛选：<strong>{scopeLabel}</strong></span></header>
    <div className="brand-ops-grid">
      <div className="brand-ops-main">
        <figure className="brand-ops-chart" aria-label="品牌任务量对比图">
          <figcaption className="brand-ops-chart-key"><span>任务量</span><span>已完成</span></figcaption>
          {observed.length ? <div className="brand-ops-bars"><svg viewBox={`0 0 720 ${Math.max(1,observed.length)*45}`} role="img" aria-label="品牌任务量对比图">
            {observed.map((row,i)=><g key={row.id} transform={`translate(0 ${45*i})`} aria-label={`${row.name}，任务量 ${row.total}，已完成 ${row.completed}`}>
              <title>{row.name} · 任务量 {row.total} · 已完成 {row.completed}</title>
              <text x="0" y="27">{row.name}</text><rect x="120" y="14" rx="3" width={540*row.total/largest} height="15"/>
              <rect x="120" y="14" rx="3" width={540*row.completed/largest} height="15"/>
            </g>)}
          </svg></div> : <div className="brand-ops-chart-empty">
            <p>{outcomes?.error || (waiting ? '正在读取品牌任务数据…' : '尚未接入可核验的品牌任务数据。')}</p>
          </div>}
        </figure>
        {summary.error ? <p role="alert">{summary.error}</p>
          : !known && <p role="status">正在读取品牌派发统计…</p>}
        <div className="brand-ops-filters">{filters}</div>
        <div className="brand-ops-table" tabIndex={0} role="region" aria-label="品牌运营明细列表">
          <table aria-label="品牌运营明细"><thead><tr>
            <th scope="col">品牌</th><th scope="col">状态</th>
            {brandMetrics.map(metric=><th key={metric} scope="col">{metric}</th>)}<th scope="col">详情</th>
          </tr></thead><tbody>{brands.map(brand => {
            const row=outcomes?.rows?.get(brand.brand_id);
            const active=activity?.rows?.get(brand.brand_id);
            const values=row && (row.state==='AVAILABLE'||row.state==='PARTIAL')?[row.total,completionRate(row),row.failed,row.unknown]:[];
            return (
            <tr key={brand.brand_id}>
              <th scope="row">{brandName(brand)}</th><td><span className="brand-ops-label" data-state={brand.status}>{statusNames[brand.status] ?? '状态待核实'}</span></td>
              {brandMetrics.map((metric,i)=>{
                const value=metric==='活跃员工'?active?.active_employee_count:values[i];
                return <td key={metric} aria-label={value==null?metric+((metric==='活跃员工'?active:row)?.state==='UNAVAILABLE'?'暂不可用':'未接入'):undefined}>
                  {typeof value==='number'?format.format(value):value??'—'}{metric==='活跃员工' && active?.state==='PARTIAL' && <small>（部分覆盖）</small>}</td>;
              })}
              <td className="brand-ops-row-actions">
                <button className="dw-button" type="button" aria-label={`下钻 ${brandName(brand)}`}
                  onClick={event => setDetail({id:brand.brand_id,trigger:event.currentTarget})}>下钻 →</button>
                <Link to={stationLink(brand.brand_id)}>进入工作站</Link>
              </td>
            </tr>
          );})}</tbody></table>
          {!brands.length && <p className="brand-ops-empty">{activeBrandCount === null ? '暂无可核实的品牌目录。' : '没有符合条件的品牌。'}</p>}
        </div>
      </div>
      <aside className="brand-ops-notes" aria-label="品牌数据说明">
        <h3>品牌数据说明</h3><p>任务按创建日，活跃员工按业务活动日统计</p>
        <dl>
          <div><dt>正式启用品牌</dt><dd>{activeBrandCount === null ? '—' : format.format(activeBrandCount)}</dd></div>
          <div><dt>品牌任务事实覆盖</dt><dd>{coverage}</dd></div>
          <div><dt>活跃员工统计</dt><dd>{activityCoverage}</dd></div>
        </dl>
        <h4>分析注意事项</h4>
        <p>品牌已启用不等于品牌有实际使用。员工授权人数不等于活跃员工。仅纳入可信业务事件的品牌对比。</p>
      </aside>
    </div>
    {detail && selection && <BrandDetail scope={scope && {...scope,brand:selection.brand_id,application}} brand={selection} known={known} rows={summary.rows.filter(row=>row.brand_id===selection.brand_id)}
      businessLink={businessLink(selection.brand_id)} trigger={detail.trigger} fallback={heading} onClose={() => setDetail(null)}/>}
  </section>;
}

import React, {useState} from 'react';
import {dispatchLabel,isDispatchModule} from '../api/platformTasks';
import {completionRate, useBusinessOutcomes, type OutcomeScope} from '../api/businessOutcomes';
import type {DispatchSummaryView} from './DispatchSummary';
import DetailDrawer from './DetailDrawer';
import BusinessDetailFacts from './BusinessDetailFacts';
import BusinessExceptions from './BusinessExceptions';
import BusinessOutcomeTrend from './BusinessOutcomeTrend';
import ReviewCollections from './ReviewCollections';
import './business-operations.css';

const domains = {
  P1:{label:'P1 数据', boundary:'报表成功与数据完整性分别判断。'},
  P2:{label:'P2 素材', boundary:'资产状态未知，不能直接判定 SKU 任务失败。'},
  P3:{label:'P3 配置', boundary:'提交成功后仍须回读目标配置，确认是否生效。'},
  P4:{label:'P4 复查', boundary:'复查完成后仍须核对复查结论。'},
} as const;
type Domain = keyof typeof domains;
const domainList = Object.keys(domains) as Domain[];
const numbers = new Intl.NumberFormat('zh-CN');
const tableMetrics = ['任务量','已完成','待执行','失败','UNKNOWN'] as const;
const metrics = [
  ['任务总量','唯一任务 ID'],
  ['已完成','有业务成功证据'],
  ['待执行','尚未开始'],
  ['失败','明确业务失败'],
  ['UNKNOWN','结果尚未确认'],
  ['完成率','已完成 / 明确终态'],
] as const;

function value(number: number | null | undefined) {
  return number == null ? '—' : numbers.format(number);
}

export default function BusinessOperations({summary,scopeLabel,scope,actorId,detailsDisabled=false}:{summary:DispatchSummaryView; scopeLabel:string; scope?:OutcomeScope; actorId?:string; detailsDisabled?:boolean}) {
  const [selected,setSelected] = useState<Domain|''>('');
  const [detail,setDetail] = useState<{domain:Domain;trigger:HTMLButtonElement}|null>(null);

  const outcomes = useBusinessOutcomes(scope);
  const snapshot = outcomes?.data;
  const current = selected ? snapshot?.domains.find(row=>row.module_id===selected) : snapshot?.totals;
  const keys = ['total','completed','pending','failed','unknown'] as const;
  const values = keys.map(key=>value(current?.[key]));
  values.push(completionRate(current));

  const known = summary.total !== null && !summary.error;
  const rows = known ? summary.rows : [];
  const unclassified = rows.filter(row=>!isDispatchModule(row.module_id)).reduce((sum,row)=>sum+row.count,0);
  const detailRows = detail && rows.filter(row=>row.module_id===detail.domain);

  return <div className="business-operations">
    <div className="business-operations-tabs" role="group" aria-label="业务域视图">
      <button type="button" aria-pressed={!selected} onClick={()=>setSelected('')}>全部业务</button>
      {domainList.map(domain=><button key={domain} type="button" aria-pressed={selected===domain}
        onClick={()=>setSelected(domain)}>{domains[domain].label}</button>)}
    </div>
    {summary.error ? <p role="alert">{summary.error}</p> : !known ? <p role="status">正在读取平台派发统计…</p> : null}
    <div className="business-operations-pair">
      <section aria-labelledby="business-status-heading">
        <header className="business-operations-heading"><h2 id="business-status-heading">{selected ? domains[selected].label+'任务状态' : '全业务任务状态'}</h2>
          <span>{scopeLabel} · 按任务创建日{current?.state==='PARTIAL'?' · 部分覆盖，仅统计已接入业务':''}</span></header>
        <dl className="business-operations-metrics">{metrics.map(([label,source],index)=><div key={label} role="group" aria-label={label}>
          <dt>{label}</dt><dd><strong aria-label={values[index]==='—'?label+'暂无数据':undefined}>{values[index]}</strong><small>{source}</small></dd>
        </div>)}</dl>
      </section>
      <section aria-labelledby="business-boundary-heading">
        <header className="business-operations-heading"><h2 id="business-boundary-heading">业务状态边界</h2></header>
        <dl className="business-operations-boundaries">{domainList.map((domain,index)=><div key={domain}>
          <span aria-hidden="true">{String(index+1).padStart(2,'0')}</span>
          <div><dt>{domains[domain].label}</dt><dd>{domains[domain].boundary}</dd></div>
        </div>)}</dl>
      </section>
    </div>
    <div className="business-operations-pair business-operations-reports">
      <section aria-labelledby="business-trend-heading">
        <header className="business-operations-heading"><h2 id="business-trend-heading">业务趋势</h2></header>
        <BusinessOutcomeTrend scope={scope} moduleId={selected} application={summary.application}
          emptyText={selected?'所选业务域暂无可核实的每日终态数据。':'尚未接入按日业务终态数据。'}/>
      </section>
      <section aria-labelledby="business-exceptions-heading">
        <header className="business-operations-heading"><h2 id="business-exceptions-heading">异常明细</h2><span>按严重程度</span></header>
        <BusinessExceptions scope={scope} moduleId={selected} application={summary.application}/>
      </section>
    </div>
    <section aria-labelledby="business-domains-heading">
      <header className="business-operations-heading"><h2 id="business-domains-heading">P1–P4 业务域对比</h2><span>选择业务域查看详情</span></header>
      <div className="station-table business-operations-table" role="region" aria-label="业务域对比" tabIndex={0}>
        <table aria-label="业务域对比"><thead><tr>
          {['业务域', ...tableMetrics,'数据覆盖','操作'].map(label=><th key={label} scope="col">{label}</th>)}
        </tr></thead><tbody>{domainList.map(domain=>{
          const row = snapshot?.domains.find(item=>item.module_id===domain);
          return <tr key={domain}>
          <th scope="row">{domains[domain].label}</th>
          {keys.map(key=><td key={key}>{value(row?.[key])}</td>)}
          <td>{row?.state==='PARTIAL'?'部分覆盖':row?.state==='AVAILABLE'?'已接入':outcomes?.error??(scope && !snapshot?'待核实':'未接入')}</td>
          <td><button type="button" className="dw-button" disabled={detailsDisabled} aria-haspopup="dialog" aria-label={'查看'+domains[domain].label+'派发明细'}
            onClick={event=>setDetail({domain,trigger:event.currentTarget})}>查看</button></td>
        </tr>;})}</tbody></table>
      </div>
    </section>
    {detail && detailRows && <DetailDrawer closeLabel="关闭派发明细" title={domains[detail.domain].label+'派发明细'} trigger={detail.trigger} onClose={()=>setDetail(null)}>
      {detail.domain==='P4' && scope && actorId && <ReviewCollections actorId={actorId} brandId={scope.brand} application={summary.application || scope.application} from={scope.from} to={scope.to}/>}
      <BusinessDetailFacts scope={scope && {...scope,application:summary.application || scope.application}} moduleId={detail.domain}/>
      <p className="business-operations-note">同一 Core 汇总快照</p>
      {unclassified>0 && <p className="business-operations-note">另有 {value(unclassified)} 条派发缺少可核验的业务域归属。</p>}
      {detailRows.length ? <div className="station-table business-operations-table" role="region" aria-label="业务域派发明细" tabIndex={0}>
        <p>平台派发次数 <strong>{value(detailRows.reduce((total,row)=>total+row.count,0))}</strong></p>
        <table aria-label="业务域派发明细"><thead><tr>
          {['品牌编号','应用编号','派发状态','次数'].map(label=><th key={label} scope="col">{label}</th>)}
        </tr></thead><tbody>{detailRows.map(row=><tr key={JSON.stringify([row.brand_id,row.application_id,row.state])}>
          <td>{row.brand_id}</td><td>{row.application_id}</td><td>{dispatchLabel(row.state)}</td><td>{value(row.count)}</td>
        </tr>)}</tbody></table>
      </div> : <p className="business-operations-note">{!known ? '暂未取得派发快照。' : unclassified ? '没有可核验归属的派发明细。' : '所选范围没有派发记录。'}</p>}
    </DetailDrawer>}
  </div>;
}

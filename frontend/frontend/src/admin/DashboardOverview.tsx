import {CockpitRefreshContext} from './CockpitRefreshContext';
import React, {useContext, useEffect, useState} from 'react';
import {Link} from 'react-router-dom';
import {useBrandOutcomes} from '../api/brandOutcomes';
import {partialActivityLabel,useEmployeeActivity} from '../api/employeeActivity';
import {runtimeMetricState,nativeMetricLabel,type RuntimeMetricState} from '../api/runtimeObservation';
import {ApiError, coreRequest} from '../api/core';
import {completionRate, useBusinessOutcomes} from '../api/businessOutcomes';
import {dispatchDates} from '../api/platformTasks';
import {brandName, type Brand} from '../workspace/catalog';
import DispatchSummary, {type DispatchSummaryView} from './DispatchSummary';
import BusinessExceptions from './BusinessExceptions';
import BusinessOutcomeTrend from './BusinessOutcomeTrend';
import './dashboard-overview.css';

type Metric = readonly [label: string, value: number | string | null, source: string];
type Runtime = {
  from: string; to: string; checked_at: string;
  event_ingest_lag_ms?:number|null;
  database_pool: {last_successful_probe_at?: string};
  api_metrics: {state:RuntimeMetricState;observation?:unknown;
    request_count: number|null; server_error_ratio: number|null; p95_ms: number|null};
};
const emptyDispatches: DispatchSummaryView = {rows: [], total: null, error: ''};
const formats = new Intl.NumberFormat('zh-CN');
const percent = new Intl.NumberFormat('zh-CN', {style: 'percent', maximumFractionDigits: 2});
const dateTime = new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium'});

function display(value: Metric[1]) {
  return value === null ? '—' : typeof value === 'number' ? formats.format(value) : value;
}

function MetricGrid({metrics}: {metrics: readonly Metric[]}) {
  return <dl className="overview-metrics">{metrics.map(([label,value,source]) => <div key={label} role="group" aria-label={label}>
    <dt>{label}</dt><dd><strong>{display(value)}</strong>{source && <small>{source}</small>}</dd>
  </div>)}</dl>;
}

function useHealth(ready: boolean, from: string, to: string) {
  const refreshEpoch = useContext(CockpitRefreshContext);
  const [runtime, setRuntime] = useState<Runtime|null>(null);
  const [portal, setPortal] = useState<boolean|null>(null);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    setRuntime(null); setPortal(null); setNotice('');
    if (!ready || !from || !to || from > to) return;
    const controller = new AbortController();
    const {signal} = controller;
    void fetch('/customize_health', {signal, cache: 'no-store', credentials: 'same-origin', redirect: 'error'})
      .then(async response => response.ok && Boolean(response.headers.get('content-type')?.startsWith('text/plain')) && (await response.text()).trim() === 'ok')
      .then(ok => {if (!signal.aborted) setPortal(ok);})
      .catch(() => {if (!signal.aborted) setPortal(false);});
    if (Date.parse(to) - Date.parse(from) >= 90 * 86400000) {
      setNotice('Core 运行快照支持不超过 90 天的查询范围。');
    } else {
      void coreRequest<Runtime>('/admin/runtime-status?' + new URLSearchParams({from,to}), {signal}).then(value => {
        if (signal.aborted) return;
        if (value?.from !== from || value.to !== to || !Number.isFinite(Date.parse(value.checked_at)) || !value.database_pool || !value.api_metrics) {
          throw new ApiError(200, 'INVALID_RESPONSE');
        }
        setRuntime(value);
      }).catch(error => {
        if (signal.aborted) return;
        setNotice(error instanceof ApiError && [401, 403].includes(error.status)
          ? '当前账号无权查看运行状态。' : '暂时无法核实 Core 与数据库状态。');
      });
    }
    return () => controller.abort();
  }, [ready,from,to,refreshEpoch]);
  return ready ? {runtime,portal,notice} : {runtime:null,portal:null,notice:''};
}

function PlatformHealth({runtime, portal, notice, systemsLink}: ReturnType<typeof useHealth> & {systemsLink: string}) {
  const api = runtime?.api_metrics;
  const state=runtimeMetricState(api,'http',runtime?.from??'',runtime?.to??'');
  const available = state==='AVAILABLE' || state==='PARTIAL';
  const source = nativeMetricLabel(state,'http',api?.observation) ?? (state==='NOT_CONNECTED' ? '监控来源未接入' : state==='NO_DATA' ? '所选时段无样本' : available ? '所选时段的监控数据' : '暂无可核实数据');
  const ratio = api?.server_error_ratio;
  const delay = api?.p95_ms;
  const count = api?.request_count;
  const requests = typeof count==='number' && Number.isSafeInteger(count) && count>=0 &&
    (available || (state==='NO_DATA' && count===0)) ? count : null;
  const eventLag=runtime?.event_ingest_lag_ms;
  const measuredLag=typeof eventLag==='number' && Number.isFinite(eventLag) && eventLag>=0;

  const probe = runtime?.database_pool.last_successful_probe_at;
  const probeTime = probe ? Date.parse(probe) : Number.NaN;
  const ping = runtime && probeTime > 0 && probeTime <= Date.parse(runtime.checked_at) ? dateTime.format(probeTime) : null;
  return <section className="overview-panel" aria-label="平台健康">
    <header className="overview-heading"><h2>平台健康</h2><span>{state==='PARTIAL'?'服务与连接为本次探测':'当前访问入口与 Core 实例'}</span></header>
    <MetricGrid metrics={[
      ['服务在线', portal === true && runtime ? 'Portal、Core 已响应' : portal === true ? 'Portal 已响应' : runtime ? 'Core 已响应' : null, '本次访问探测'],
      ['API 请求量', requests, source],
      ['5xx 错误率', available && typeof ratio === 'number' && ratio >= 0 && ratio <= 1 ? percent.format(ratio) : null, state==='PARTIAL'?'':source],
      ['API P95 延迟', available && typeof delay === 'number' && Number.isFinite(delay) && delay >= 0 ? formats.format(delay) + ' ms' : null, state==='PARTIAL'?'':source],
      ['数据库连接', ping ? '探测通过' : null, ping ? '最近成功探测 ' + ping : '暂无可核实的连接探测'],
      ['事件采集延迟', measuredLag ? formats.format(eventLag)+' ms' : null, measuredLag ? '事件发生至首次入库的 P95' : '当前范围无可核实的采集延迟'],
    ]}/>
    {notice && <p role="status">{notice}</p>}
    <footer className="overview-footer"><Link to={systemsLink}>查看系统监控 →</Link></footer>
  </section>;
}

type OverviewProps = {
  ready: boolean; brand: string; brands: Brand[]; range: string; start: string; end: string;
  systemsLink: string; businessLink: string; brandsLink: string;
};

export default function DashboardOverview(props:OverviewProps) {
  const {ready,brand,brands,range,start,end}=props;
  const sections=(summary:DispatchSummaryView)=><OverviewSections {...props} summary={summary}/>;
  return <div className="cockpit-overview">{ready
    ? <DispatchSummary brand={brand} brands={brands} range={range} start={start} end={end} overview={sections}/>
    : sections(emptyDispatches)}</div>;
}

function OverviewSections({ready,brand,brands,range,start,end,systemsLink,businessLink,brandsLink,summary}:OverviewProps & {summary:DispatchSummaryView}){
  const {from,to}=dispatchDates(range,start,end);
  const {total,error,application}=summary;
  const listed=brands.slice(0,5);
  const activity=useEmployeeActivity([brand,...listed.map(b=>b.brand_id)],ready?{from,to}:undefined,application);
  const selectedActivity=activity?.rows?.get(brand);
  const activitySource=selectedActivity?.state==='PARTIAL'?partialActivityLabel+' · 业务活动日':selectedActivity?.state==='AVAILABLE'?'按业务活动日去重':
    activity?.error??(selectedActivity?.state==='UNAVAILABLE'?'员工使用统计暂不可用':'员工使用事件尚无完整覆盖');
  const health = useHealth(ready, from, to);

  const outcomes = useBusinessOutcomes(ready ? {brand,from,to,application} : undefined);
  const brandOutcomes=useBrandOutcomes(listed.map(row=>row.brand_id),ready?{from,to}:undefined,application);
  function brandDetailLink(id:string) {
    const target=new URL(brandsLink,window.location.origin);
    target.searchParams.set('brand_id',id);
    if(application)target.searchParams.set('application_id',application);
    return target.pathname+target.search;
  }

    const business = outcomes?.data?.totals;
    const source = business?.state === 'PARTIAL' ? '部分覆盖，仅统计已接入业务' : business?.state === 'AVAILABLE' ? '已完成 / 明确终态' :
      business?.state === 'NOT_CONNECTED' ? '业务终态来源未接入' : outcomes?.error ?? '业务终态待核实';
    const known = total !== null;

    return <>
      <div className="overview-grid">
        <PlatformHealth {...health} systemsLink={systemsLink}/>
        <section className="overview-panel" aria-label="业务经营">
          <header className="overview-heading"><h2>业务经营</h2><span>按任务创建日统计</span></header>
          <MetricGrid metrics={[
            ['业务任务总量', business?.total??null, '按唯一任务 ID 去重'],
            ['已完成', business?.completed??null, '有业务成功证据'],
            ['待执行', business?.pending??null, '尚未开始'],
            ['明确失败', business?.failed??null, '有失败证据'],
            ['UNKNOWN', business?.unknown??null, '结果尚未确认'],
            ['活跃员工', selectedActivity?.active_employee_count??null, activitySource],
          ]}/>
          {outcomes?.error ? <p role="alert">业务结果{outcomes.error}。</p> : error ? <p role="alert">{error}</p> : ready && !known ? <p role="status">正在读取平台派发统计…</p> : null}
          <footer className="overview-footer"><span>业务完成率 <strong>{completionRate(business)}</strong> <small>{source}</small></span><Link to={businessLink}>查看业务运行 →</Link></footer>
        </section>
      </div>
      <div className="overview-grid overview-grid-detail">
        <section aria-label="业务运行趋势">
          <header className="overview-heading"><h2>业务运行趋势</h2><span>业务终态</span></header>
          <BusinessOutcomeTrend scope={ready?{from,to,brand}:undefined} application={application}/>
        </section>
        <section aria-label="需要管理员关注">
          <header className="overview-heading"><h2>需要管理员关注</h2></header>
          <BusinessExceptions scope={ready?{from,to,brand}:undefined} application={application} attentionOnly/>
        </section>
      </div>
      <section aria-label="品牌运行概览" className="overview-brands">
        <header className="overview-heading"><h2>品牌运行概览</h2><Link to={brandsLink}>进入品牌运营分析 →</Link></header>
        <div className="overview-table" tabIndex={0} role="region" aria-label="品牌运行概览列表">
          <table aria-label="品牌运行概览"><thead><tr>
            <th scope="col">品牌</th><th scope="col">状态</th><th scope="col">任务量</th><th scope="col">已完成</th>
            <th scope="col">失败</th><th scope="col">UNKNOWN</th><th scope="col">活跃员工</th><th scope="col">操作</th>
          </tr></thead><tbody>
            {listed.map(item => {
              const byBrand=brandOutcomes?.rows?.get(item.brand_id);
              return <tr key={item.brand_id}><td>{brandName(item)}</td><td>{item.status === 'ACTIVE' ? '有效' : '停用'}</td>
                {[byBrand?.total,byBrand?.completed,byBrand?.failed,byBrand?.unknown].map((count,index) => <td key={index}>{display(count??null)}</td>)}
                <td>{display(activity?.rows?.get(item.brand_id)?.active_employee_count??null)}{activity?.rows?.get(item.brand_id)?.state==='PARTIAL' && <small>（部分覆盖）</small>}</td><td><Link to={brandDetailLink(item.brand_id)}>下钻 →</Link></td>
              </tr>;
            })}
            {!brands.length && <tr><td colSpan={8}>{ready ? '没有符合条件的品牌。' : '暂无可核实的品牌目录。'}</td></tr>}
          </tbody></table>
        </div>
      </section>
    </>;
}

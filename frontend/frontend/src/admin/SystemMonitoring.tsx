import React, {useEffect, useState} from 'react';
import {ApiError, coreRequest} from '../api/core';
import {runtimeMetricState,nativeMetricLabel,type RuntimeMetricState} from '../api/runtimeObservation';
import {dispatchDates} from '../api/platformTasks';
import {useAuth} from '../auth/AuthProvider.jsx';
import DetailDrawer from './DetailDrawer';
import './system-monitoring.css';

const sourceLabels = {
  AVAILABLE:'已接入',
  NO_DATA:'所选时段无数据',
  NOT_CONNECTED:'未接入',
  UNAVAILABLE:'暂不可用',
};
type SourceState = keyof typeof sourceLabels;
const observedStates = {HEALTHY:'正常',DEGRADED:'性能下降',DOWN:'不可用'} as const;
type InfrastructureState = SourceState | keyof typeof observedStates;
function infrastructureText(state?:InfrastructureState) {
  if (state && Object.hasOwn(observedStates,state)) return observedStates[state as keyof typeof observedStates];
  return sourceText(state as SourceState|undefined);
}
type Metrics<K extends string> = {state:RuntimeMetricState;observation?:unknown} & Record<K, number|null>;
const apiMetrics = [
  ['request_count','请求总量','count'], ['success_ratio','2xx 比例','ratio'],
  ['client_error_ratio','4xx 比例','ratio'], ['server_error_ratio','5xx 比例','ratio'],
  ['p50_ms','P50 延迟','ms'],
] as const;
const queryMetrics = [['error_ratio','查询失败比例','ratio'], ['p95_ms','查询 P95','ms']] as const;
const infrastructure = [['gateway','Nginx / ALB'],['nas','共享文件存储'],['logging','日志采集'],['scheduler','后台调度']] as const;
type RuntimeStatus = {
  checked_at: string; from:string; to:string;
  instance: {
    source_version:string|null; database_engine:string; functions_gate:'BLOCKED'|'NOT_REPORTED';
    review_dispatch_enabled:boolean; operation_receipts:boolean; operation_receipt_uploads:boolean;
  };
  database_pool:{open:number; in_use:number; idle:number; limit:number|null; wait_count_total:number; wait_duration_ms_total:number; last_successful_probe_at?:string};
  api_metrics:Metrics<typeof apiMetrics[number][0] | 'p95_ms' | 'p99_ms'>;
  database_query_metrics:Metrics<typeof queryMetrics[number][0]>;
  infrastructure:Record<typeof infrastructure[number][0], InfrastructureState>;
  alerts:{state:SourceState; items:{id:string; occurred_at:string; service:string; category:string; severity:string; request_id:string|null; status:string}[]};
};

function metricText(value:number|null|undefined, unit:string) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—';
  if (unit === 'ratio') return value <= 1 ? new Intl.NumberFormat('zh-CN',{style:'percent',maximumFractionDigits:2}).format(value) : '—';
  return value.toLocaleString('zh-CN') + (unit === 'ms' ? ' ms' : '');
}

function sourceText(state:RuntimeMetricState|undefined) {
  return state && state!=='PARTIAL' && Object.hasOwn(sourceLabels,state) ? sourceLabels[state] : '未能核实';
}

function emptyAlertText(alerts?:RuntimeStatus['alerts']) {
  if (alerts?.state==='NO_DATA' && alerts.items.length===0) return '所选时段无运行异常。';
  if (alerts?.state==='AVAILABLE' || alerts?.state==='NO_DATA') return '未能核实';
  return sourceText(alerts?.state);
}

function checkedTime(value:string) {
  return Number.isFinite(Date.parse(value))
    ? new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'medium'}).format(new Date(value))
    : '—';
}

function validSnapshot(value:RuntimeStatus, from:string, to:string) {
  if (value?.from!==from || value.to!==to || !value.instance || !value.database_pool || !value.infrastructure ||
      !value.api_metrics || !value.database_query_metrics || !Array.isArray(value.alerts?.items)) return false;
  const instance=value.instance, pool=value.database_pool;
  return typeof value.checked_at==='string' && Number.isFinite(Date.parse(value.checked_at)) &&
    typeof instance.database_engine==='string' && Boolean(instance.database_engine.trim()) &&
    ['BLOCKED','NOT_REPORTED'].includes(instance.functions_gate) &&
    [instance.review_dispatch_enabled,instance.operation_receipts,instance.operation_receipt_uploads]
      .every(flag=>typeof flag==='boolean') &&
    [pool.open,pool.in_use,pool.idle,pool.wait_count_total,pool.wait_duration_ms_total]
      .every(count=>Number.isSafeInteger(count) && count>=0) &&
    (pool.limit===null || (Number.isSafeInteger(pool.limit) && pool.limit>0));
}

async function readPortalHealth(signal:AbortSignal) {
  const response = await fetch('/customize_health',{signal,cache:'no-store',credentials:'same-origin',redirect:'error'});
  return response.ok && response.headers.get('Content-Type')?.startsWith('text/plain') && (await response.text()).trim() === 'ok';
}

export default function SystemMonitoring({range,start,end}:{range:string;start:string;end:string}) {
  const {from,to} = dispatchDates(range,start,end);
  const {refresh:refreshIdentity}=useAuth();
  const [detail,setDetail]=useState<{id:string;trigger:HTMLButtonElement}|null>(null);
  const [refresh,setRefresh] = useState(0);
  const [status,setStatus] = useState<RuntimeStatus|null>(null);
  const [portal,setPortal] = useState<boolean|null>(null);
  const [notice,setNotice] = useState('');
  useEffect(()=>{
    setStatus(null);
    setDetail(null);
  },[from,to,refreshIdentity]);
  useEffect(() => {
    let controller:AbortController|undefined;
    function clear() {
      controller?.abort();
      setStatus(null);setPortal(null);setDetail(null);setNotice('');
    }
    if (!from || !to || from > to || Date.parse(to)-Date.parse(from) >= 90*86400000) {
      clear();
      setNotice('请选择有效且不超过 90 天的日期范围。');
      return;
    }
    function load() {
      if(document.hidden) { clear(); return; }
      controller?.abort();
      setNotice('');
      setPortal(null);
      controller=new AbortController();
      const {signal}=controller;
      void readPortalHealth(signal).then(value=>{if(!signal.aborted)setPortal(Boolean(value));})
        .catch(()=>{if(!signal.aborted)setPortal(false);});
      void coreRequest<RuntimeStatus>('/admin/runtime-status?'+new URLSearchParams({from,to}),{signal}).then(value=>{
        if(signal.aborted)return;
        if(!validSnapshot(value,from,to)) throw new Error('Invalid runtime status response');
        setStatus(value);
        setDetail(current=>current && value.alerts.state==='AVAILABLE' &&
          value.alerts.items.some(item=>item.id===current.id) ? current : null);
      }).catch(error=>{
        if(signal.aborted)return;
        setStatus(null);
        setDetail(null);
        if(error instanceof ApiError && [401,403].includes(error.status)) {
          setNotice('当前账号无权查看运行状态。');
          if(error.status===403)void refreshIdentity();
        } else setNotice('暂时无法核实 Core 与数据库状态。');
      });
    }
    function revalidate() {
      clear();
      load();
    }
    load();
    const timer=window.setInterval(load,60_000);
    document.addEventListener('visibilitychange',revalidate);
    window.addEventListener('pageshow',revalidate);
    window.addEventListener('pagehide',clear);
    return ()=>{
      controller?.abort();window.clearInterval(timer);
      document.removeEventListener('visibilitychange',revalidate);
      window.removeEventListener('pageshow',revalidate);
      window.removeEventListener('pagehide',clear);
    };
  },[from,to,refresh,refreshIdentity]);
  const platform = status?.instance;
  const pool = status?.database_pool;
  const apiState=runtimeMetricState(status?.api_metrics,'http',from,to);
  const queryState=runtimeMetricState(status?.database_query_metrics,'gorm',from,to);
  const api = apiState==='AVAILABLE'||apiState==='PARTIAL' ? status?.api_metrics : undefined;
  const requestCount=api?.request_count ?? (apiState==='NO_DATA' && status?.api_metrics.request_count===0 ? 0 : null);
  const databaseQueries = queryState==='AVAILABLE'||queryState==='PARTIAL' ? status?.database_query_metrics : undefined;
  const alerts = status?.alerts.state==='AVAILABLE' ? status.alerts.items : [];
  const selected = detail && status?.from===from && status.to===to ? alerts.find(item=>item.id===detail.id) : undefined;
  const services = [
    {name:'Portal', state:portal ? '探针可用' : portal===false ? '未能核实' : '—', source:'当前页面入口', checked:portal===true},
    {name:'Core', state:status ? '查询成功' : '未能核实', source:platform?.source_version ?? '当前请求实例', checked:Boolean(status)},
    {name:'Functions · P1–P4', state:platform?.functions_gate==='BLOCKED' ? '执行入口已隔离' : '未能核实', source:'当前 Core 执行门禁'},
    {name:'数据库', state:status ? '查询成功' : '未能核实', source:platform?.database_engine ?? '—', checked:Boolean(status)},
    ...infrastructure.map(([key,name])=>({name,state:infrastructureText(status?.infrastructure[key]),source:'监控数据源'})),
    {name:'复查派发', state:platform ? platform.review_dispatch_enabled ? '已启用' : '已停用' : '—', source:'当前 Core'},
    {name:'操作回执', state:platform ? platform.operation_receipts ? '已启用' : '已停用' : '—',
      source:platform ? platform.operation_receipt_uploads ? '上传回执已启用' : '上传回执已停用' : '—'},
  ];

  return <div className="system-monitoring">
    {notice ? <p role="alert">{notice}</p> : !status && <p role="status">正在读取运行状态…</p>}
    <div className="system-monitoring-metrics">
      <section aria-labelledby="system-api-heading">
        <header className="system-monitoring-heading"><h2 id="system-api-heading">API 运行指标</h2><span>{nativeMetricLabel(apiState,'http',status?.api_metrics.observation)??sourceText(apiState)}</span></header>
        <dl className="system-monitoring-grid">
          {apiMetrics.map(([key,label,unit])=><div key={key}><dt>{label}</dt><dd>{metricText(key==='request_count'?requestCount:api?.[key],unit)}</dd></div>)}
          <div><dt>P95 / P99 延迟</dt><dd>{metricText(api?.p95_ms,'ms')} / {metricText(api?.p99_ms,'ms')}</dd></div>
        </dl>
      </section>
      <section aria-labelledby="system-database-heading">
        <header className="system-monitoring-heading"><h2 id="system-database-heading">数据库运行指标</h2><span>当前 Core 实例的连接池</span></header>
        <dl className="system-monitoring-grid">
          <div><dt>打开连接 / 连接上限</dt><dd>{metricText(pool?.open,'count')} / {metricText(pool?.limit,'count')}</dd></div>
          <div><dt>使用中连接</dt><dd>{metricText(pool?.in_use,'count')}</dd></div>
          <div><dt>空闲连接</dt><dd>{metricText(pool?.idle,'count')}</dd></div>
          <div><dt>最近成功探测</dt><dd className="system-monitoring-time">{pool?.last_successful_probe_at
            ? checkedTime(pool.last_successful_probe_at) : '—'}</dd></div>
          <div><dt>连接池累计等待次数</dt><dd>{metricText(pool?.wait_count_total,'count')}</dd></div>
          <div><dt>连接池累计等待时间</dt><dd>{metricText(pool?.wait_duration_ms_total,'ms')}</dd></div>
          {queryMetrics.map(([key,label,unit])=><div key={key}><dt>{label}</dt><dd>{metricText(databaseQueries?.[key],unit)}</dd></div>)}
        </dl>
        <p className="system-monitoring-note">查询统计 · {nativeMetricLabel(queryState,'gorm',status?.database_query_metrics.observation)??sourceText(queryState)}</p>
      </section>
    </div>
    <section aria-labelledby="system-services-heading">
      <header className="system-monitoring-heading"><h2 id="system-services-heading">服务与基础设施状态</h2><button className="dw-button" onClick={()=>setRefresh(n=>n+1)}>刷新监控</button></header>
      <table className="system-monitoring-services" aria-labelledby="system-services-heading">
        <colgroup><col/><col className="system-monitoring-service-state"/></colgroup>
        <thead><tr><th scope="col">服务及来源</th><th scope="col">当前状态</th></tr></thead>
        <tbody>{services.map(service=><tr key={service.name}>
          <th scope="row">{service.name}<small>{service.source}</small></th>
          <td><span data-checked={service.checked ? 'true' : undefined}>{service.state}</span></td>
        </tr>)}</tbody>
      </table>
      {status && <p className="system-monitoring-note">核对时间（北京时间）{checkedTime(status.checked_at)}</p>}
    </section>
    <section aria-labelledby="system-alerts-heading">
      <header className="system-monitoring-heading"><h2 id="system-alerts-heading">运行异常</h2></header>
      <div className="station-table"><table aria-labelledby="system-alerts-heading"><thead><tr><th>时间</th><th>服务</th><th>异常类型</th><th>级别</th><th>关联 ID</th><th>状态</th><th aria-label="操作"/></tr></thead>
        <tbody>{alerts.length ? alerts.map(item=><tr key={item.id}><td>{checkedTime(item.occurred_at)}</td><td>{item.service}</td><td>{item.category}</td>
          <td>{item.severity}</td><td>{item.request_id ?? '—'}</td><td>{item.status}</td><td><button type="button" className="monitoring-drill" onClick={e=>setDetail({id:item.id,trigger:e.currentTarget})}>查看</button></td></tr>)
          : <tr><td colSpan={7}>{emptyAlertText(status?.alerts)}</td></tr>}</tbody>
      </table></div>
      {selected && detail && <DetailDrawer title={selected.service+' · '+selected.category} closeLabel="关闭异常详情" trigger={detail.trigger} onClose={()=>setDetail(null)}>
        <dl className="monitoring-alert-details">
          <dt>说明</dt><dd>{checkedTime(selected.occurred_at)} · {selected.severity} · {selected.status}</dd>
          <dt>数据可信状态</dt><dd>Core 告警快照 · {from} 至 {to}。最近核对 {checkedTime(status!.checked_at)}。</dd>
          <dt>关联证据</dt><dd>事件 ID · {selected.id}<br/>关联 ID · {selected.request_id ?? '—'}</dd>
          <dt>下一步</dt><dd>按{selected.request_id?'关联 ID':'事件 ID'}核对对应服务的原始记录。</dd>
        </dl>
      </DetailDrawer>}
    </section>
  </div>;
}

import {observationWindow} from '../api/runtimeObservation';
import {currentCount,snapshotTime} from '../api/currentManagementCount';
import React, { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ApiError, coreAll, coreList, coreRequest } from '../api/core';
import { message, type Failure } from './OperationGuard';
import DetailDrawer from './DetailDrawer';
import AdminTable from './AdminTable';
import AdminAreaOverview from './AdminAreaOverview';
import AuditTrend, { type AuditSummary } from './AuditTrend';

type AccessDenials = {
  source:'CORE_HTTP_OBSERVATIONS';
  date:string;
  state:'PARTIAL'|'NOT_CONNECTED'|'UNATTRIBUTABLE'|'UNAVAILABLE';
  count:number|null;
  observation?:unknown;
};
type ManagementSummary = AuditSummary & {access_denials?:AccessDenials};
type AuditRow = Record<string, unknown>;
type Page = { items: AuditRow[]; next_cursor: string | null };
type Reading<T> = { data: T | null; pending: boolean; error: string; restart?: boolean };
type Filters = { date: string; brand_id: string; actor_id: string; application_id: string; from: string; to: string; status: string };
type Reads = { summary: Reading<ManagementSummary>; failures: Reading<Page>; details: Reading<Page> };

const dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
const initialFilters: Filters = { date: '', brand_id: '', actor_id: '', application_id: '', from: '', to: '', status: '' };
const auditColumns: [string, string][] = [['occurred_at','北京时间'],['actor_id','员工'],['brand_id','品牌'],['application_id','应用'],['action','操作'],['status','结果'],['receipt_id','收据']];
const areaAuditColumns: [string, string][] = [
  ['occurred_at', '发生时间'], ['category', '事件类型'], ['actor_id', '操作者'], ['scope', '品牌 / 应用'],
  ['object', '操作对象'], ['status', '结果'], ['receipt_id', '关联 ID'],
];
const auditCategories: Record<string, string> = {MANAGEMENT: '管理操作', AUTHENTICATION: '身份认证', BUSINESS: '业务事件'};
const displayID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
function auditID(row: AuditRow, ...keys: string[]) {
  const details = row.details as Record<string, unknown> | undefined;
  return keys.map(key => details?.[key]).find((value): value is string => typeof value === 'string' && displayID.test(value));
}
const auditTime = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'medium'});
const auditStatuses: Record<string,string> = {success:'成功',failed:'失败',cancelled:'已取消',partial:'部分完成'};
const filterCatalogs = {
  brand_id:['/admin/brands','品牌编号'],
  actor_id:['/employees','员工编号'],
  application_id:['/applications','应用编号'],
} as const;
type FilterCatalog = keyof typeof filterCatalogs;
type FilterOption = { id:string; name:string };
const empty = <T,>(): Reading<T> => ({ data: null, pending: false, error: '' });
const resetReads = (): Reads => ({ summary: empty(), failures: empty(), details: empty() });

function summaryResponse(value: ManagementSummary) {
  const count = (number: unknown) => Number.isSafeInteger(number) && (number as number) >= 0;
  const timestamp = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
  if (value?.timezone !== 'Asia/Shanghai' || !/^\d{4}-\d{2}-\d{2}$/.test(value.date) ||
      !timestamp(value.as_of) || !timestamp(value.window_start) || !timestamp(value.window_end) ||
      value.coverage?.source !== 'CORE_STORED_AUDIT' || typeof value.coverage.complete !== 'boolean' ||
      !['UNVERIFIED','VERIFIED_BUSINESS_ACTORS'].includes(value.coverage.employee_scope) ||
      !count(value.totals?.audit_event_count) || !count(value.totals?.failed_audit_event_count) ||
      [value.totals.management_event_count, value.totals.permission_change_event_count]
        .some(metric => metric !== undefined && !count(metric)) ||
      !(value.totals.audited_employee_count === null || count(value.totals.audited_employee_count)) ||
      !Array.isArray(value.hourly) || value.hourly.length !== 24 ||
      value.hourly.some(bucket => !timestamp(bucket?.start_at) || typeof bucket.is_partial !== 'boolean' ||
        [bucket.audit_event_count, bucket.audited_employee_count, bucket.failed_audit_event_count].some(metric => metric !== null && !count(metric)))) {
    throw new ApiError(200, 'INVALID_RESPONSE');
  }
  return value;
}

function accessDenialMetric(summary:ManagementSummary|null, date:string, filtered:boolean):[string,number|null,string] {
  const label='访问拒绝';
  const row=summary?.access_denials;
  if (!row) return [label,null,'暂无独立统计来源'];
  if (filtered) return [label,null,'当前筛选无法归属访问拒绝'];
  if (row.source==='CORE_HTTP_OBSERVATIONS' && summary.date===date && row.date===date) {
    const window=observationWindow(row.observation,'http',date,date);
    if (row.state==='PARTIAL' && window==='OBSERVED' && typeof row.count==='number' && Number.isSafeInteger(row.count) && row.count>=0) {
      return [label,row.count,date+' · Core API 401/403 · 部分覆盖'];
    }
    if (row.state==='NOT_CONNECTED' && row.count===null && (row.observation===undefined || window==='EMPTY')) {
      return [label,null,'所选日期暂无已记录样本'];
    }
  }
  return [label,null,'访问拒绝统计暂不可用'];
}

function auditPaths(filters: Filters) {
  const date = filters.date || dateFormat.format(new Date());
  const dayStart = `${date}T00:00:00+08:00`;
  const dayEnd = new Date(Date.parse(dayStart) + 86_400_000).toISOString();
  const shared = new URLSearchParams();
  for (const name of ['brand_id','actor_id','application_id'] as const) {
    const value = filters[name].trim();
    if (value) shared.set(name, value);
  }
  const summary = new URLSearchParams(shared);
  summary.set('date', date);
  const failures = new URLSearchParams(shared);
  failures.set('sort','occurred_at_desc');
  failures.set('occurred_from',dayStart);
  failures.set('occurred_to',dayEnd);
  failures.set('status','failed');
  failures.set('limit','10');
  const details = new URLSearchParams(failures);
  details.set('occurred_from', filters.from ? `${filters.from.length === 16 ? filters.from + ':00' : filters.from}+08:00` : dayStart);
  details.set('occurred_to', filters.to ? `${filters.to.length === 16 ? filters.to + ':00' : filters.to}+08:00` : dayEnd);
  details.set('limit','50');
  if (filters.status) details.set('status',filters.status);
  else details.delete('status');
  return {
    date,
    summary: '/statistics/audit-summary?' + summary,
    failures: '/audit-events?' + failures,
    details: '/audit-events?' + details,
  };
}

export default function AuditDashboard({areaPresentation = false}: {areaPresentation?: boolean}) {
  const [detail,setDetail]=useState<{list:'failures'|'details';row:AuditRow;button:HTMLButtonElement}>();
  const [filters, setFilters] = useState(initialFilters);
  const [reads, setReads] = useState(resetReads);
  const [denied, setDenied] = useState('');
  const [filterError, setFilterError] = useState('');
  const [keyword, setKeyword] = useState('');
  const [category, setCategory] = useState('');
  const active = useRef(initialFilters);
  const paths = useRef(auditPaths(initialFilters));
  const requests = useRef<Partial<Record<keyof Reads, AbortController>>>({});
  const catalogRequests = useRef<Partial<Record<FilterCatalog, AbortController>>>({});
  const [catalogs,setCatalogs] = useState<Partial<Record<FilterCatalog, FilterOption[]>>>({});
  const lock = useRef(false);

  function invalidate() {
    Object.values(requests.current).forEach(controller => controller.abort());
    requests.current = {};
    Object.values(catalogRequests.current).forEach(controller => controller.abort());
    catalogRequests.current = {};
  }
  function clear() {
    invalidate();
    setReads(resetReads());
    setCatalogs({});
  }

  async function loadCatalog(key:FilterCatalog) {
    if (lock.current || document.hidden || catalogs[key] || catalogRequests.current[key]) return;
    const controller=new AbortController();
    catalogRequests.current[key]=controller;
    try {
      const rows=await coreAll<Record<string,unknown>>(filterCatalogs[key][0],controller.signal);
      if (controller.signal.aborted) return;
      const idKey=key === 'actor_id' ? 'employee_id' : key;
      const options=rows.flatMap(row=>{
        const id=row[idKey];
        return typeof id === 'string' && typeof row.name === 'string' ?
          [{id,name:typeof row.display_name === 'string' ? row.display_name : row.name}] : [];
      });
      setCatalogs(previous=>({...previous,[key]:options}));
    } catch (error) {
      const status=(error as Failure).status;
      if (!controller.signal.aborted && (status === 401 || status === 403)) {
        lock.current=true;
        clear();
        setDenied(status === 401 ? '登录已失效，请重新登录。' : '当前账号无权查看审计数据。');
      }
    } finally {
      if (catalogRequests.current[key] === controller) delete catalogRequests.current[key];
    }
  }

  async function read(key: keyof Reads, cursor?: string) {
    if (lock.current || document.hidden || (cursor && requests.current[key])) return;
    requests.current[key]?.abort();
    const controller = new AbortController();
    requests.current[key] = controller;
    const { signal } = controller;
    const path = paths.current[key];
    setReads(previous => ({
      ...previous, [key]: { data: cursor ? previous[key].data : null, pending: true, error: '' },
    }));
    try {
      if (key === 'summary') {
        const data = summaryResponse(await coreRequest<ManagementSummary>(path,
          areaPresentation ? { signal, auditManagementMetrics: true } : { signal }));
        if (!signal.aborted) setReads(previous => ({ ...previous, summary: { data, pending: false, error: '' } }));
      } else {
        const data = await coreList<AuditRow>(cursor ? `${path}&cursor=${encodeURIComponent(cursor)}` : path, signal);
        if (!signal.aborted) setReads(previous => ({
          ...previous, [key]: { data: { ...data, items: cursor ? [...(previous[key].data?.items ?? []), ...data.items] : data.items }, pending: false, error: '' },
        }));
      }
    } catch (error) {
      if (signal.aborted) return;
      const failure = error as Failure;
      if (failure.status === 401 || failure.status === 403) {
        lock.current = true;
        clear();
        setDenied(failure.status === 401 ? '登录已失效，请重新登录。' : '当前账号无权查看审计数据。');
        return;
      }
      const restart = failure.code === 'CURSOR_INVALID';
      setReads(previous => ({ ...previous, [key]: {
        data: previous[key].data, pending: false,
        error: restart ? '分页已失效，请从第一页重新查询。' : message(failure), restart,
      } }));
    } finally {
      if (requests.current[key] === controller) delete requests.current[key];
    }
  }

  function revalidate() {
    clear();
    if (document.hidden) return;
    lock.current = false;
    setDenied('');
    paths.current = auditPaths(active.current);
    // Each of these reads rechecks the current superadmin permission on Core.
    void read('summary');
    void read('failures');
    void read('details');
  }
  useEffect(() => {
    revalidate();
    const suspend = () => flushSync(clear);
    const visibility = () => document.hidden ? suspend() : revalidate();
    const restore = (event: PageTransitionEvent) => { if (event.persisted) revalidate(); };
    window.addEventListener('pagehide', suspend);
    window.addEventListener('pageshow', restore);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      invalidate();
      window.removeEventListener('pagehide', suspend);
      window.removeEventListener('pageshow', restore);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  function apply(event: React.FormEvent) {
    event.preventDefault();
    if (filters.date && (!/^\d{4}-\d{2}-\d{2}$/.test(filters.date) || !Number.isFinite(Date.parse(filters.date)))) {
      setFilterError('请输入有效的审计日期。');
      return;
    }
    setFilterError('');
    const next = auditPaths(filters);
    const previous = paths.current;
    active.current = filters;
    paths.current = next;
    const keys = ['summary','failures','details'] as const;
    const changed = keys.filter(key => next[key] !== previous[key]);
    for (const key of changed.length ? changed : keys) void read(key);
  }

  function clearFilters() {
    setFilters(initialFilters);
    setFilterError('');
    setKeyword('');
    setCategory('');
    active.current = initialFilters;
    revalidate();
  }

  const resultFilter=<label>结果<select value={filters.status} onChange={event => setFilters({ ...filters, status: event.target.value })}>
    <option value="">全部</option><option value="success">成功</option><option value="failed">失败</option><option value="cancelled">已取消</option><option value="partial">部分完成</option>
  </select></label>;

  function catalogLabel(field: FilterCatalog, value: unknown) {
    return catalogs[field]?.find(option => option.id === value)?.name ?? (typeof value === 'string' && value ? value : undefined);
  }

  function filterDetails(row: AuditRow) {
    const text = keyword.trim().toLowerCase();
    const candidates = [row.actor_id, catalogLabel('actor_id', row.actor_id), row.action, row.receipt_id,
      auditID(row, 'resource_id', 'employee_id', 'grant_id', 'role_id', 'task_id'), auditID(row, 'request_id', 'correlation_id')];
    return (!category || row.category === category) && (!text || candidates.some(value => typeof value === 'string' && value.toLowerCase().includes(text)));
  }

  function renderList(key: 'failures' | 'details', title: string, pageLabel: string) {
    const { data, pending, error, restart } = reads[key];
    const cursor = data?.next_cursor;
    const shown = areaPresentation && key === 'details' ? data?.items.filter(filterDetails) : data?.items;
    return <section className={areaPresentation ? 'area-demo-result' : undefined} id={`audit-${key}`} aria-label={title} aria-busy={pending}>
      <h3>{title}</h3>
      {pending && <p role="status">正在查询{title}…</p>}
      {error && <p role="alert">{error}</p>}
      {data && <AdminTable rows={shown ?? []} columns={areaPresentation ? areaAuditColumns : auditColumns}
        actions={row=><button type="button" className="dw-button" aria-haspopup="dialog" onClick={event=>setDetail({list:key,row,button:event.currentTarget})}>详情</button>} renderCell={(column,row)=>{
        if (column === 'occurred_at' && typeof row.occurred_at === 'string' && Number.isFinite(Date.parse(row.occurred_at))) {
          return <time dateTime={row.occurred_at}>{auditTime.format(new Date(row.occurred_at))}</time>;
        }
        if (column === 'status' && typeof row.status === 'string') return auditStatuses[row.status];
        if (areaPresentation && column === 'category' && typeof row.category === 'string') return auditCategories[row.category];
        if (areaPresentation && column === 'scope') return [catalogLabel('brand_id',row.brand_id), catalogLabel('application_id',row.application_id)].filter(Boolean).join(' / ') || '—';
        if (areaPresentation && column === 'object') return <span className="area-demo-account">
          {typeof row.action === 'string' && row.action}<small>{auditID(row, 'resource_id', 'employee_id', 'grant_id', 'role_id', 'task_id')}</small>
        </span>;
        if (areaPresentation && column === 'receipt_id') return <span className="area-demo-account">
          {typeof row.receipt_id === 'string' ? row.receipt_id : '—'}<small>{auditID(row, 'request_id', 'correlation_id')}</small>
        </span>;
        if (Object.hasOwn(filterCatalogs,column)) return catalogs[column as FilterCatalog]?.find(option=>option.id===row[column])?.name;
        return undefined;
      }}/>}
      {detail?.list===key && shown?.includes(detail.row) && <DetailDrawer title="审计事件详情" closeLabel="关闭审计详情" trigger={detail.button} onClose={()=>setDetail(undefined)}>
        <dl className="dw-dispatch-detail">{[
          ['发生时间',typeof detail.row.occurred_at==='string' && Number.isFinite(Date.parse(detail.row.occurred_at))?auditTime.format(new Date(detail.row.occurred_at)):undefined],
          ['操作者',detail.row.actor_id],['品牌',detail.row.brand_id],['应用',detail.row.application_id],
          ['操作',detail.row.action],['对象编号',auditID(detail.row,'resource_id','employee_id','grant_id','role_id','task_id')],
          ['结果',auditStatuses[String(detail.row.status)]??detail.row.status],['回执编号',detail.row.receipt_id],
          ['请求编号',auditID(detail.row,'request_id')],['关联编号',auditID(detail.row,'correlation_id')],
        ].map(([label,value])=><React.Fragment key={String(label)}><dt>{String(label)}</dt><dd>{typeof value==='string' && value?value:'—'}</dd></React.Fragment>)}</dl>
      </DetailDrawer>}
      {error && <button type="button" onClick={() => void read(key, restart ? undefined : cursor || undefined)}>
        {restart ? '重新查询' : '重试'}{title}
      </button>}
      {cursor && !error && <button type="button" disabled={pending} onClick={() => void read(key, cursor)}>{pageLabel}</button>}
    </section>;
  }

  if (denied) return <p role="alert">{denied}</p>;
  const summary = reads.summary.data;
  const unknown=summary?.unknown_operations;
  const scoped=!!(active.current.brand_id.trim()||active.current.application_id.trim());
  const currentUnknown=!scoped && unknown?.time_basis==='CURRENT'?currentCount(unknown,'count'):null;
  const unknownNote=scoped && unknown?.state==='UNATTRIBUTABLE' && unknown.time_basis==='CURRENT' && unknown.count===null?'当前存量无法按品牌或应用归属':currentUnknown?'当前存量 · '+snapshotTime(currentUnknown):'当前存量暂无可信数据';
  return <>
    {!areaPresentation && <nav className="audit-jump-links" aria-label="审计页面导航">
      <a href="#audit-overview">概览</a><a href="#audit-filters">筛选</a><a href="#audit-failures">最新失败</a><a href="#audit-details">审计明细</a>
    </nav>}
    <div id="audit-overview">
    {reads.summary.pending && <p role="status">正在查询审计汇总…</p>}
    {reads.summary.error && <><p role="alert">{reads.summary.error}</p><button type="button" onClick={() => void read('summary')}>重试审计汇总</button></>}
    {areaPresentation && <AdminAreaOverview title="管理审计" source="Core 已记录事件" metrics={[
      ['管理操作事件', summary?.totals.management_event_count ?? null,
        summary?.totals.management_event_count === undefined ? '暂不可统计' : '所选日期与范围'],
      ['权限变更', summary?.totals.permission_change_event_count ?? null,
        summary?.totals.permission_change_event_count === undefined ? '暂不可统计' : '已记录的成功权限变更'],
      accessDenialMetric(summary,paths.current.date,scoped || !!active.current.actor_id.trim()), ['UNKNOWN 操作', currentUnknown?.count??null, unknownNote],
    ]} notesTitle="审计覆盖说明" notesSource="可信边界" notes={[
      ['管理操作审计', '展示 Core 已持久化的审计记录。'],
      ['员工实际使用行为', '已记录的身份和业务事件可查，页面访问量与在线人数未纳入。'],
      ['跨模块业务终态', '按已接入且可信的业务回传核对。'],
    ]}/>}
    {summary && (areaPresentation ? <details className="area-demo-trend"><summary>查看审计趋势</summary><AuditTrend summary={summary}/></details> : <AuditTrend summary={summary}/>)}
    </div>
    {areaPresentation && <div className="area-demo-filters" role="group" aria-label="审计快速筛选">
      <label>操作者、对象或关联 ID<input type="search" value={keyword} onChange={event => setKeyword(event.target.value)}/></label>
      <label>事件类型<select value={category} onChange={event => setCategory(event.target.value)}>
        <option value="">全部事件类型</option>{Object.entries(auditCategories).map(([id,label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      {resultFilter}
      <button type="button" className="dw-button" onClick={clearFilters}>清除筛选</button>
      <button type="submit" className="dw-button primary" form="audit-filters">查询审计</button>
      <p className="area-demo-subtext audit-filter-scope">关键词与事件类型即时筛选已加载的审计明细。结果在查询后生效。</p>
    </div>}
    <form id="audit-filters" className={areaPresentation ? 'admin-form area-demo-audit-filters' : 'admin-form'} onSubmit={apply}>
      <fieldset><legend>汇总与列表共用筛选</legend>
        <label>审计日期（北京时间）<input type="date" min="2000-01-01" max={dateFormat.format(new Date())} value={filters.date} onChange={event => setFilters({ ...filters, date: event.target.value })}/></label>
        {(Object.keys(filterCatalogs) as FilterCatalog[]).map(key =>
          <label key={key}>{filterCatalogs[key][1]}<input list={`audit-options-${key}`} placeholder="搜索名称或输入编号" value={filters[key]} onFocus={()=>void loadCatalog(key)} onChange={event => setFilters({ ...filters, [key]: event.target.value })}/>
            <datalist id={`audit-options-${key}`}>{catalogs[key]?.map(option=><option key={option.id} value={option.id} label={option.name}/>)}</datalist>
          </label>
        )}
      </fieldset>
      <fieldset><legend>仅筛选审计明细 · 北京时间</legend>
        <label>起始时间<input type="datetime-local" value={filters.from} onChange={event => setFilters({ ...filters, from: event.target.value })}/></label>
        <label>结束时间（不含）<input type="datetime-local" value={filters.to} onChange={event => setFilters({ ...filters, to: event.target.value })}/></label>
        {!areaPresentation && resultFilter}
      </fieldset>
      {!areaPresentation && <button type="submit">查询审计</button>}
      {filterError && <p role="alert">{filterError}</p>}
    </form>
    {!areaPresentation && renderList('failures', '最新失败', '加载更多失败记录')}
    {renderList('details', '审计明细', '加载更多审计明细')}
    {areaPresentation && <><h2>审计与安全异常</h2>{renderList('failures', '最新失败', '加载更多失败记录')}</>}
  </>;
}

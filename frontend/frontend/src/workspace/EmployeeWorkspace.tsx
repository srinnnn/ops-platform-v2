import React, { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Link, Navigate, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, coreAll, type CoreEmployee } from '../api/core';
import { bioreApp, bioreBrand, reviewState, taskPage, type ReviewTask } from '../api/p4';
import UiIcon from '../ui/UiIcon.jsx';
import { operationReceiptsEnabled } from '../api/operations';
import DigitalWorkspaceShell, { DeskPageHeading } from '../layout/DigitalWorkspaceShell';
import { allowedActions, readBrandAccess } from './brandAccess';
import { applicationPath, brandName, dailyReportPath, modules, type Application, type Brand } from './catalog';
import {readReportQueue,type ReportRow} from './reportQueue';
import PlatformDispatches from './PlatformDispatches';
import DailyTaskList from './DailyTaskList';
import StoreDailyReport, {isDailyReport,isReportBrand} from './StoreDailyReport';
import AutomationDesk, {planLabels,type Plan} from './AutomationDesk';
import AssetSearch, { canSearchAssets } from './AssetSearch';
import ConfigPreview, { configRoute } from './ConfigPreview';
import EmployeeFeedback from './EmployeeFeedback';
import FieldDictionary from './FieldDictionary';
import ReviewSchedules from './ReviewSchedules';
import BioreReview from './BioreReview';
import { reviewPath } from './reviewNavigation';
import { executionStates } from './reviewExecution';
import './employee-workspace.css';

type TaskReading =
  | { status: 'outside' | 'unavailable' | 'denied' }
  | { status: 'ready'; items: ReviewTask[]; next: string | null };

type Scope = { reviewAccess?: 'view' | 'execute'; brand: Brand | undefined; apps: Application[]; tasks: TaskReading; message?: string };

const noScope: Scope = { brand: undefined, apps: [], tasks: { status: 'outside' } };
const moduleIcons = { P1: 'data', P2: 'image', P3: 'settings', P4: 'check' };
const moduleLabels = { P1: '数据工作台', P2: '素材工作台', P3: '配置工作台', P4: '复查工作台' };
const queueLimit = 8;
const scopeRefreshMs = 60_000;

async function readScope(brands: Brand[], brandId: string, user: CoreEmployee, signal: AbortSignal, readQueue: boolean): Promise<Scope> {
  const brand = brands.find(item => item.brand_id === (brandId || bioreBrand));
  if (!brand) return brandId ? { ...noScope, message: '该品牌不存在或当前账号无权访问。' } : noScope;

  const access = await readBrandAccess(user.employee_id, brand.brand_id, user.is_superadmin, signal);
  const apps = access.membershipEffective
    ? access.apps.filter(app => app.active === true).map(app => ({ ...app, actions: allowedActions(app, access.permission) })).filter(app => app.actions.length > 0)
    : [];
  const review = apps.find(app => app.module_id === 'P4' && app.application_id === bioreApp);
  const scope = { ...noScope, brand, apps };
  if (signal.aborted || brand.brand_id !== bioreBrand || !review || !allowedActions(review, access.permission).includes('view')) {
    return scope;
  }

  const reviewAccess = allowedActions(review, access.permission).includes('execute') ? 'execute' : 'view';
  if (!readQueue) return { ...scope, reviewAccess };
  try {
    const page = await taskPage(user.employee_id, signal);
    return { ...scope, reviewAccess, tasks: { status: 'ready', ...page } };
  } catch (error) {
    if (error instanceof ApiError && [401, 403].includes(error.status)) {
      return { ...scope, apps: apps.filter(app => app !== review), tasks: { status: 'denied' } };
    }
    return { ...scope, reviewAccess, tasks: { status: 'unavailable' } };
  }
}

function useWorkspace(user: CoreEmployee, brandId: string, inReview: boolean, dispatches=false) {
  const [brands, setBrands] = useState<Brand[]>([]);
  const [reading, setReading] = useState<{ brandId: string; scope: Scope } | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function cancel() {
      request?.abort();
      clearTimeout(timer);
    }

    function suspend() {
      cancel();
      flushSync(() => {
        setBrands([]);
        setReading(null);
      });
    }

    async function load() {
      cancel();
      // Keep an open input form mounted during a background permission check.
      if (!inReview) setReading(null);
      if (document.hidden) return;
      const controller = new AbortController();
      request = controller;
      const { signal } = controller;
      let directoryLoaded = false;
      try {
        const result = await coreAll<Brand>('/brands', signal);
        if (signal.aborted) return;
        const active = result.filter(brand => brand.status === 'ACTIVE');
        directoryLoaded = true;
        setBrands(active);
        const selection = dispatches && !brandId ? noScope : await readScope(active, brandId, user, signal, !inReview && !dispatches);
        if (!signal.aborted) {
          setReading({ brandId, scope: selection });
          if (selection.tasks.status !== 'denied') timer = setTimeout(load, scopeRefreshMs);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ApiError && [401, 403].includes(error.status)) {
          if (!directoryLoaded) setBrands([]);
          setReading({ brandId, scope: { ...noScope, message: '当前账号已无权读取该工作范围。' } });
        } else {
          setReading({ brandId, scope: { ...noScope, message: '工作范围暂时无法读取，请刷新后再试。' } });
        }
      }
    }

    function onVisibility() {
      if (document.hidden) suspend();
      else void load();
    }

    function restore(event: PageTransitionEvent) {
      if (event.persisted) void load();
    }

    void load();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', suspend);
    window.addEventListener('pageshow', restore);
    return () => {
      cancel();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', suspend);
      window.removeEventListener('pageshow', restore);
    };
  }, [user, brandId, revision, inReview, dispatches]);

  function refresh() {
    setReading(null);
    setRevision(value => value + 1);
  }
  return { brands, scope: reading?.brandId === brandId ? reading.scope : null, refresh };
}

function taskPath(task: ReviewTask) {
  return reviewPath({task_id: task.task_id});
}

const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: 'long', day: 'numeric', weekday: 'long',
});
const taskFilters = [
  { id: 'all', label: '全部', matches: () => true },
  { id: 'pending', label: '待执行', matches: (state?: string) => ['AWAITING_UPLOAD','AWAITING_CONFIRMATION','PREPARED','DISPATCHING','QUEUED','PENDING','WAITING_LOGIN','RUNNING'].includes(state ?? '') },
  { id: 'running', label: '自动执行中', matches: (state?: string) => state === 'RUNNING' },
  { id: 'confirmation', label: '等待确认', matches: (state?: string) => ['AWAITING_CONFIRMATION', 'AWAITING_UPLOAD', 'WAITING_LOGIN'].includes(state ?? '') },
  { id: 'failed', label: '失败', matches: (state?: string) => state === 'FAILED' },
] as const;

function unavailable(tasks: TaskReading, pending: boolean) {
  if (pending) return '正在读取任务…';
  if (tasks.status === 'outside') return '当前范围暂无已接入的个人任务列表。';
  if (tasks.status === 'denied') return '当前账号无权读取复查任务。';
  if (tasks.status === 'unavailable') return '复查任务暂时无法读取，请刷新后再试。';
  return '';
}

function TaskRows({ items, brand }: { items: ReviewTask[]; brand: string }) {
  return <ul className="dw-task-list">
    {items.map(task => {
      const state = reviewState(task);
      const done = ['COMPLETED', 'SUCCEEDED'].includes(state ?? '');
      const waiting = taskFilters[3].matches(state);
      const label = executionStates.get(state ?? '')?.label ?? '待确认';
      const action = done ? '查看结果' : waiting ? '处理确认' : state === 'FAILED' ? '查看失败' : '查看进度';
      const tone = done ? 'green' : waiting ? 'amber' : state === 'FAILED' ? 'red' : 'blue';
      return <li key={task.task_id}>
        <Link className="dw-task-row" to={taskPath(task)}>
          <span className="dw-task-text">
            <strong>{task.source?.name || '碧柔复查'}</strong>
            <small>{brand} · 复查工作台 · {task.task_id}</small>
          </span>
          <span className="dw-task-state" data-tone={tone}>{label}</span>
          <span className="dw-row-button">{action}</span>
        </Link>
      </li>;
    })}
  </ul>;
}

function planMatches(filter:string,state:string){
  return filter==='all' || (filter==='pending' && ['SCHEDULED','PENDING'].includes(state)) ||
    (filter==='running' && state==='RUNNING') || (filter==='confirmation' && state==='AWAITING_APPROVAL') ||
    (filter==='failed' && state==='FAILED');
}
function planLink(id:string){return '/workspace/plans?brand_id='+encodeURIComponent(import.meta.env.VITE_P2_ANTA_BRAND_ID)+'#plan-'+encodeURIComponent(id);}
export function TaskQueue({ tasks, pending, input, brand,plans,planError,reports,reportErrors=[],reportPending=false,dispatchesPath }: {
  dispatchesPath?:string;plans?:Plan[]|null;planError:string;reports?:ReportRow[];reportErrors?:string[];reportPending?:boolean;
  tasks: TaskReading; pending: boolean; input: React.RefObject<HTMLInputElement | null>; brand: string;
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<(typeof taskFilters)[number]['id']>('all');
  const rows = tasks.status === 'ready' ? tasks.items : [];
  const found = rows.filter(row => [row.task_id, row.source?.name || '碧柔复查', brand, 'P4 复查工作台']
    .some(value => value.toLowerCase().includes(query.trim().toLowerCase())));
  const active = taskFilters.find(item => item.id === filter) ?? taskFilters[0];
  const filtered = found.filter(row => active.matches(reviewState(row)));
  const planRows=plans??[];
  const searchedPlans=planRows.filter(row=>planMatches(filter,row.status)&&[row.sku,row.id,'安踏 素材查询 P2'].some(v=>v.toLowerCase().includes(query.trim().toLowerCase())));
  const reportMatches=(reports??[]).filter(row=>planMatches(filter,row.state)&&[row.id,row.brandName,row.title,'P1 日报'].some(v=>v.toLowerCase().includes(query.trim().toLowerCase())));
  const feedback = (plans!==undefined || reports!==undefined || reportErrors.length || reportPending) && tasks.status==='outside' ? '' : unavailable(tasks, pending);

  return <section aria-labelledby="dw-queue-title" id="dw-task-queue">
    <div className="dw-queue-head">
      <div><h2 id="dw-queue-title">我的任务</h2><p>{tasks.status === 'ready' && plans===undefined && !reports ? '碧柔复查 · 最近任务' : '查看已接入的任务与处理状态'}</p></div>
      <div className="dw-queue-tools">
        {dispatchesPath && <Link className="dw-text-link" to={dispatchesPath}>查看我的平台派发记录 →</Link>}
        <input ref={input} type="search" aria-label="搜索任务或品牌" placeholder="搜索任务或品牌"
          value={query} onChange={event => setQuery(event.target.value)}/>
        <button className="dw-button" type="button" onClick={() => { setQuery(''); setFilter('all'); }}>重置</button>
      </div>
    </div>
    <div className="dw-task-tabs" role="group" aria-label="任务状态筛选">
      {taskFilters.map(item => <button type="button" key={item.id} aria-pressed={filter === item.id}
        onClick={() => setFilter(item.id)}>
        {item.label}{(tasks.status === 'ready'||plans!=null||reports!==undefined) && <span>{rows.filter(task => item.matches(reviewState(task))).length+planRows.filter(row=>planMatches(item.id,row.status)).length+(reports??[]).filter(row=>planMatches(item.id,row.state)).length}</span>}
      </button>)}
    </div>
    <div className="dw-surface">
      {reportErrors.map(error=><p key={error} role="alert">{error}</p>)}
      {reportPending && <p role="status">正在读取报数任务…</p>}
      {!!reportMatches.length && <ul className="dw-task-list">{reportMatches.slice(0,queueLimit).map(row=><li key={row.brandId+':'+row.id}><Link reloadDocument={row.external} to={row.href} className="dw-task-row"><span className="dw-task-text"><strong>{row.title}</strong><small>{row.brandName} · 日报</small></span><span className="dw-task-state">{row.label}</span><span className="dw-row-button">查看记录</span></Link></li>)}</ul>}
      {feedback && <p className="dw-empty" role="status">{feedback}</p>}
      {planError && <p role="alert">{planError}</p>}
      {plans===null && !planError && <p>正在读取素材查询任务…</p>}
      {!!filtered.length && <TaskRows items={filtered.slice(0, queueLimit)} brand={brand}/>}
      {!!searchedPlans.length && <ul className="dw-task-list">{searchedPlans.slice(0,queueLimit).map(row=><li key={row.id}><Link className="dw-task-row" to={planLink(row.id)}><span className="dw-task-text"><strong>{row.sku}</strong><small>安踏 · 素材查询</small></span><span className="dw-task-state" data-tone={row.status==='FAILED'?'red':row.status==='SUCCEEDED'?'green':'blue'}>{planLabels[row.status]||row.status}</span><span className="dw-row-button">查看任务</span></Link></li>)}</ul>}
      {!reportErrors.length && !reportPending && !reportMatches.length && !feedback && !planError && plans!==null && !filtered.length && !searchedPlans.length && <p className="dw-empty" role="status">{rows.length||planRows.length||reports?.length?'没有匹配的近期任务。':plans===undefined && reports===undefined?'暂无复查任务。':'暂无个人任务。'}</p>}
    </div>
    {tasks.status === 'ready' && <div className="dw-queue-more"><Link className="dw-text-link"
      to={reviewPath()}>查看全部复查任务 →</Link></div>}
  </section>;
}

const moduleLinks = (Object.keys(modules) as (keyof typeof modules)[]).map(id => ({
  path: '/workspace/' + id.toLowerCase(), label: moduleLabels[id], icon: moduleIcons[id], badge: id,
}));
const employeeGroups = [
  { label: '工作空间', links: [{ path: '/workspace', label: '工作总览', icon: 'home' }, ...moduleLinks] },
  { label: '效率工具', links: [
    { path: '/workspace/templates', label: '我的工作流', icon: 'layers' },
    { path: '/workspace/plans', label: '执行计划', icon: 'clock' },
    { path: '/workspace/history', label: '执行记录', icon: 'history' },
    { path: '/workspace/feedback', label: '使用反馈', icon: 'help' },
  ] },
];
const sectionHeadings = {
  dispatches:{title:'平台派发记录',eyebrow:'EXECUTION HISTORY',empty:''},
  feedback:{title:'使用反馈',eyebrow:'FEEDBACK',empty:''},
  dictionary:{title:'数据字典',eyebrow:'FIELD DICTIONARY',empty:'请选择品牌查看字典。'},
  templates: { title: '我的工作流', eyebrow: 'MY WORKFLOWS', empty: '当前范围没有工作流模板。' },
  plans: { title: '执行计划', eyebrow: 'SCHEDULED EXECUTION', empty: '当前范围没有执行计划。' },
  history: { title: '执行记录', eyebrow: 'EXECUTION HISTORY', empty: '暂无已结束的复查任务。' },
};

function AppList({ apps, brand, message }: { apps: Application[]; brand: Brand | undefined; message: string }) {
  if (!apps.length || !brand) return <p className="dw-empty" role="status">{message}</p>;
  return <ul className="dw-app-list">
    {apps.map(app => {
      const daily = dailyReportPath(brand.brand_id, app);
      const config = configRoute(brand.brand_id, app);
      const modulePage = config ? '/workspace/p3' : isDailyReport(brand.brand_id,app) ? '/workspace/p1' : canSearchAssets(brand.brand_id,app) ? '/workspace/p2' : '';
      const path = daily ?? (modulePage ? modulePage + '?' + new URLSearchParams({brand_id:brand.brand_id}) : brand.brand_id === bioreBrand && app.application_id === bioreApp
        ? reviewPath() : applicationPath(brand.brand_id, app.application_id));
      return <li key={app.application_id}><Link to={path} reloadDocument={Boolean(daily)}>
        <span><strong>{app.name}</strong><small>{app.module_id} · {brandName(brand)}</small></span><UiIcon name="arrow"/>
      </Link></li>;
    })}
  </ul>;
}

function ReportHistory({brands,user,filter}:{brands:Brand[];user:CoreEmployee;filter?:string}) {
  const [allowed,setAllowed]=useState<{brand:string;app:Application}[]>([]);
  const [error,setError]=useState(false);
  useEffect(()=>{
    const c=new AbortController();setAllowed([]);setError(false);
    const job='p1-anf-hco-daily-report';
    const relevant=brands.filter(brand=>isReportBrand(brand.brand_id));
    Promise.all(relevant.map(async brand=>{
      try{
        const info=await readBrandAccess(user.employee_id,brand.brand_id,user.is_superadmin,c.signal);
        const entry=info.apps.find(app=>app.active && app.application_id===job && app.module_id==='P1');
        if(!entry || !info.membershipEffective)return [];
        const app={...entry,actions:allowedActions(entry,info.permission)};
        return isDailyReport(brand.brand_id,app)?[{brand:brand.brand_id,app}]:[];
      }catch(e){if(!c.signal.aborted && !(e instanceof ApiError && e.status===403))setError(true);return [];}
    })).then(groups=>{if(!c.signal.aborted)setAllowed(groups.flat());});
    return ()=>c.abort();
  },[brands,user]);
  return <>{error && <p role="alert">部分品牌报数范围无法读取。</p>}{allowed.map(item=><StoreDailyReport key={item.brand} {...item} employee={user.employee_id} listOnly historyFilter={filter}/>)}</>;
}

function WorkOverview({ user, brandId, selectBrand, section }: {
  user: CoreEmployee; brandId: string; selectBrand: (id: string) => void; section: string;
}) {
  const inReview = section === 'p4' && brandId === bioreBrand;
  const { brands, scope, refresh } = useWorkspace(user, brandId, inReview || ['p1','p2','p3'].includes(section), section==='dispatches');
  const dailyApp = scope?.apps.find(app => app.actions.includes('view') && scope.brand && dailyReportPath(scope.brand.brand_id,app));
  const dailyPath = dailyApp && scope?.brand && dailyReportPath(scope.brand.brand_id,dailyApp);
  const storeReport = scope?.apps.find(app=>isDailyReport(brandId,app));
  const assetApp = scope?.apps.find(app => canSearchAssets(brandId,app));
  const configApp = scope?.apps.find(app => configRoute(brandId,app));
  const [denied,setDenied] = useState(false);
  const reportDenied = useCallback((error:unknown) => {
    if (error instanceof ApiError && [401,403].includes(error.status)) setDenied(true);
  },[]);
  const search = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState('全部');
  const historyStates: Record<string, string[]> = {已完成:['COMPLETED','SUCCEEDED'],失败:['FAILED'],结果待核实:['UNKNOWN']};
  const selected = brands.find(brand => brand.brand_id === brandId);
  const tasks = scope?.tasks ?? noScope.tasks;
  const recent = tasks.status === 'ready' ? tasks.items : [];
  const waiting = recent.filter(task => taskFilters[3].matches(reviewState(task)) || ['FAILED','UNKNOWN'].includes(reviewState(task)??'')).slice(0, 3);
  const brandPath = selected ? '/brands/' + encodeURIComponent(selected.brand_id) : '/brands';
  const taskBrand = scope?.brand ? brandName(scope.brand) : '碧柔';
  const moduleId = section.toUpperCase() as keyof typeof modules;
  const module = Object.hasOwn(modules, moduleId) ? moduleId : null;
  const subpage = sectionHeadings[section as keyof typeof sectionHeadings];
  const current = module ? moduleLabels[module] : subpage?.title ?? (section === 'apps' ? '选择工作台' : '工作总览');
  const scoped = (path: string) => brandId ? path + '?' + new URLSearchParams({ brand_id: brandId }) : path;
  const groups = employeeGroups.map(group => ({
    ...group, links: group.links.map(link => ({ ...link, path: scoped(link.path) })),
  }));
  const [planData,setPlanData]=useState<{plans:Plan[]|null;error:string}>({plans:null,error:''});
  const receivePlans=useCallback((plans:Plan[]|null,error:string)=>setPlanData({plans,error}),[]);
  const automationBrand=import.meta.env.VITE_P2_ANTA_BRAND_ID;
  const [assetError,setAssetError]=useState('');
  const [allAssets,setAllAssets]=useState<Brand[]|null>(null);
  useEffect(()=>{
    setAllAssets(null);setAssetError('');
    if(brandId || !automationBrand || !brands.some(b=>b.brand_id===automationBrand))return;
    const c=new AbortController();
    readBrandAccess(user.employee_id,automationBrand,user.is_superadmin,c.signal).then(access=>{
      if(!c.signal.aborted && access.membershipEffective && access.apps.some(app=>app.active && canSearchAssets(automationBrand,{...app,actions:allowedActions(app,access.permission)})))setAllAssets(brands);
    }).catch(e=>{if(!c.signal.aborted && !(e instanceof ApiError && e.status===403))setAssetError('安踏素材查询授权暂时无法读取。');});return ()=>c.abort();
  },[brands,brandId,automationBrand,user]);
  const automationAvailable=brandId ? Boolean(assetApp) : allAssets===brands;
  const [reportLoad,setReportLoad]=useState<{directory:Brand[];items:ReportRow[];errors:string[];supported:boolean}|null>(null);
  useEffect(()=>{
    if(section!=='home'||!brands.length)return;
    const c=new AbortController();
    readReportQueue(brands.filter(b=>!brandId||b.brand_id===brandId),user,c.signal).then(data=>{if(!c.signal.aborted)setReportLoad({directory:brands,...data});})
      .catch(()=>{if(!c.signal.aborted)setReportLoad({directory:brands,items:[],errors:['日报任务暂时无法读取。'],supported:false});});
    return ()=>c.abort();
  },[brands,section,brandId,user]);
  const reportData=reportLoad?.directory===brands?reportLoad:null;
  const attentionReports=reportData?.items.filter(row=>row.attention)??[];
  const extraLinks = [
    { path: brandPath, label: '品牌工作台' },
    { path: '/downloads', label: '品牌工具集' },
    { path: '/welcome', label: '门户欢迎页' },
    ...(operationReceiptsEnabled() ? [{ path: '/operations', label: '我的操作' }] : []),
  ];

  return <DigitalWorkspaceShell kind="employee" user={user} current={current} groups={groups}
    toolsLabel="帮助" extraLinks={extraLinks}
    sidebar={section!=='feedback' && <div className="dw-brand-picker">
      <label htmlFor="dw-employee-brand">品牌范围</label>
      <div className="dw-brand-choice">
        <span>当前品牌</span>
        <select id="dw-employee-brand" aria-label="品牌范围" value={brandId} onChange={event => selectBrand(event.target.value)}>
          <option value="">全部品牌</option>
          {brandId && !selected && <option value={brandId} disabled>当前品牌</option>}
          {brands.map(brand => <option key={brand.brand_id} value={brand.brand_id}>{brandName(brand)}</option>)}
        </select>
      </div>
    </div>}
    actions={<>
      {user.is_superadmin && <Link className="dw-button" to="/admin/cockpit" aria-label="管理中台"><UiIcon name="shield"/><span>管理中台</span></Link>}
      {section === 'home' && <button className="dw-button" type="button" aria-label="搜索" onClick={() => search.current?.focus()}><UiIcon name="search"/><span>搜索</span></button>}
    </>}>
    {section === 'home' ? <section aria-labelledby="dw-employee-heading">
      <DeskPageHeading id="dw-employee-heading" eyebrow="MY WORKSPACE" title="今天，把重要的工作交给系统。"
        subtitle="快速安排任务，系统自动执行；需要你判断时，再提醒你介入。" meta={dateFormat.format(new Date())}/>
      {assetError && <p role="alert">{assetError}</p>}
      {scope?.message && <p className="dw-scope-message" role="alert">{scope.message}</p>}
      <section aria-labelledby="dw-quick-title">
        <div className="dw-section-head"><h2 id="dw-quick-title">快速操作</h2><span>常用操作，一步开始</span></div>
        <div className="dw-quickbar">
          <QuickAction path={scoped('/workspace/apps')} icon="plus" title="创建任务" description="从已授权的工作台开始"/>
          <QuickAction path={scoped('/workspace/templates')} icon="layers" title="从模板创建" description="使用工作流配置"/>
          <QuickAction path={automationAvailable?scoped('/workspace/plans'):undefined} icon="brands" title="批量创建" description={automationAvailable?"一次安排多个货号":"当前品牌未接入批量执行"}/>
          <QuickAction path={automationAvailable?scoped('/workspace/plans')+'#latest':scoped('/workspace/history')} icon="resume" title="继续上次工作"
            description={automationAvailable?"查看最近的执行计划":"查看最近的执行记录"}/>
        </div>
      </section>
      <TaskQueue reports={reportData?.supported?reportData.items:undefined} reportPending={brands.length>0 && !reportData} reportErrors={reportData?.errors} plans={automationAvailable?planData.plans:undefined} planError={automationAvailable?planData.error:''} tasks={tasks} pending={scope === null} input={search} brand={taskBrand} dispatchesPath={scoped('/workspace/dispatches')}/>
      <div className="dw-section-head"><h2>常用工作流</h2><Link className="dw-text-link" to={scoped('/workspace/templates')}>查看全部 →</Link></div>
      <Link className="dw-text-link" to={scoped('/workspace/templates')}>使用个人或公共模板</Link>
      <div className="dw-employee-lower">
        <section>
          <div className="dw-section-head"><h2>执行计划</h2><Link className="dw-text-link" to={scoped('/workspace/plans')}>查看日程 →</Link></div>
          {scope?.reviewAccess && <ReviewSchedules brand={brandId}/>}
          {automationAvailable ? <AutomationDesk section="home" onPlans={receivePlans}/> : scope?.reviewAccess ? null : <p>当前品牌没有可安排的自动任务。</p>}
        </section>
        <section className="dw-surface dw-attention" aria-labelledby="employee-waiting">
          <h3 id="employee-waiting"><UiIcon name="alert"/>需要你处理</h3>
          {attentionReports.map(row=><Link key={row.brandId+row.id} reloadDocument={row.external} className="dw-note-row" to={row.href}><strong>{row.title}</strong><small>{row.brandName} · {row.label}</small></Link>)}
          {automationAvailable && planData.plans?.filter(p=>['FAILED','UNKNOWN','AWAITING_APPROVAL','BLOCKED'].includes(p.status)).map(p=><Link className="dw-note-row" key={p.id} to={planLink(p.id)}><strong>{p.sku}</strong><small>{planLabels[p.status]}</small></Link>)}
          {waiting.length ? waiting.map(task => <Link className="dw-note-row" key={task.task_id} to={taskPath(task)}>
            <strong>{task.source?.name || '碧柔复查'}</strong><small>{task.task_id} · {executionStates.get(reviewState(task) ?? '')?.label}</small>
          </Link>) : automationAvailable || attentionReports.length ? null : reportData?.errors.length ? <p>部分品牌任务读取失败。</p> : reportData?.supported ? <p>当前没有需要处理的任务。</p> : <p>{unavailable(tasks, scope === null) || '近期复查任务无需确认。'}</p>}
        </section>
      </div>
      <button type="button" className="dw-button dw-workspace-refresh" onClick={refresh} disabled={scope === null}>刷新工作站</button>
    </section> : <section>
      <DeskPageHeading eyebrow={subpage?.eyebrow ?? (module ? module + ' · WORKSPACE' : 'WORKSPACE APPS')} title={current}
        subtitle={section==='feedback'?'向管理员反馈使用问题或提出改进建议。':selected ? '当前品牌为' + brandName(selected) : '使用品牌筛选查看已授权的工作范围。'}/>
      {section==='p1' && <Link className="dw-button" to={scoped('/workspace/dictionary')}>查看数据字典</Link>}
      {section==='apps' && automationAvailable && <Link className="dw-button" to={scoped('/workspace/plans')}>安排定时任务</Link>}
      {section==='apps' && scope?.reviewAccess === 'execute' && <Link className="dw-button" to={reviewPath({mode:'create'})}>创建碧柔复查</Link>}
      {section === 'dispatches' ? (scope?.message ? <p role="alert">{scope.message} <button className="dw-button" onClick={refresh}>刷新权限</button></p> : <PlatformDispatches brand={brandId} brands={brands} apps={scope?.apps??[]} ready={scope!==null}/>) : section === 'feedback' ? <EmployeeFeedback key={user.employee_id} brands={brands} currentBrandId={brandId} directoryError={!brands.length ? scope?.message : undefined} retryDirectory={refresh}/> : section === 'dictionary' ? <FieldDictionary user={user} brands={brandId?brands.filter(b=>b.brand_id===brandId):brands}/> : section === 'p1' && storeReport ? <StoreDailyReport brand={brandId} app={storeReport} employee={user.employee_id}/> : section === 'p2' && assetApp ? <><AssetSearch name={assetApp.name}/><AutomationDesk section="p2"/></> : section === 'p3' && configApp ? <ConfigPreview key={configApp.application_id} brand={brandId} app={configApp}/> : inReview ? denied ? <div role="alert">当前复查授权已失效。 <button className="dw-button" onClick={()=>{refresh();setDenied(false);}}>重新读取授权</button></div>
        : scope?.reviewAccess ? <BioreReview employee={user.employee_id} canCreate={scope.reviewAccess==='execute'} onDenied={reportDenied}/>
        : <p role="status">{scope?.message || (scope ? '当前账号无碧柔复查访问权限。' : '正在核对复查授权…')}</p>
        : <>

      {(section === 'history' || section === 'templates') && <div className="dw-task-tabs" aria-label="列表筛选">
        {(section==='history' ? ['全部','已完成','失败','结果待核实'] : ['全部','我的模板','公司公共模板']).map(label=>
          <button key={label} aria-pressed={tab===label} onClick={()=>setTab(label)}>{label}</button>)}
      </div>}
      {section==='plans' && scope?.reviewAccess && <ReviewSchedules brand={brandId}/>}
      {['plans','templates','history'].includes(section) && (automationAvailable ? <AutomationDesk section={section} filter={tab} admin={user.is_superadmin}/> : section!=='history' && !(section==='plans' && scope?.reviewAccess) && <p>当前品牌没有可安排的自动任务。</p>)}
      {!['templates','plans'].includes(section) && (section!=='history' || tasks.status!=='outside' || (!automationAvailable && !dailyPath && !storeReport)) && <><div className="dw-section-head"><h2>{section === 'history' ? '近期复查结果' : section === 'plans' ? '即将执行' : section === 'templates' ? '可用模板' : '可用应用'}</h2></div>
      <div className="dw-surface">
        {section === 'history' ? (() => {
          const completed = recent.filter(task => (historyStates[tab] || ['COMPLETED','SUCCEEDED','FAILED','CANCELLED','UNKNOWN']).includes(reviewState(task) ?? ''));
          return completed.length ? <TaskRows items={completed} brand={taskBrand}/> :
            <p className="dw-empty">{unavailable(tasks, scope === null) || subpage.empty}</p>;
        })() : subpage ? <p className="dw-empty">{subpage.empty}</p> : !brandId ? <div className="dw-brand-links">
            <p>选择品牌查看可用应用</p>{brands.map(b=><button key={b.brand_id} className="dw-button" onClick={()=>selectBrand(b.brand_id)}>{brandName(b)}</button>)}
            {!brands.length && <p role="status">{scope?.message || (scope===null?'正在读取品牌…':'暂无可用品牌。')}</p>}
          </div> : <AppList apps={(scope?.apps ?? []).filter(app => !module || app.module_id === module)}
            brand={scope?.brand} message={scope?.message || (scope === null ? '正在核对品牌授权…' : '当前范围暂无可用应用。')}/>}
      </div>
      </>}
      {section==='history' && <Link className="dw-text-link" to={scoped('/workspace/dispatches')}>查看我的平台派发记录 →</Link>}
      {section==='history' && storeReport && <StoreDailyReport brand={brandId} app={storeReport} employee={user.employee_id} historyFilter={tab}/>}
      {section==='history' && !brandId && <ReportHistory brands={brands} user={user} filter={tab}/>}
      {dailyPath && (section === 'p1' || section === 'history') &&
        <DailyTaskList path={dailyPath} historyFilter={section === 'history' ? tab : undefined}/>}
      </>}
    </section>}
  </DigitalWorkspaceShell>;
}

function QuickAction({ path, icon, title, description }: {
  path?: string; icon: string; title: string; description: string;
}) {
  const contents = <><span className="dw-quick-icon"><UiIcon name={icon}/></span>
    <span><strong>{title}</strong><small>{description}</small></span></>;
  return path ? <Link className="dw-quick" to={path}>{contents}</Link> :
    <div className="dw-quick" aria-disabled="true">{contents}</div>;
}

export default function EmployeeWorkspace({ user }: { user: CoreEmployee }) {
  const [params, setParams] = useSearchParams();
  const { section = 'home' } = useParams();
  const brandId = params.get('brand_id') ?? '';
  if (section !== 'home' && section !== 'apps' && !moduleLinks.some(link => link.path === '/workspace/' + section) &&
      !Object.hasOwn(sectionHeadings, section)) return <Navigate to="/workspace" replace/>;
  return <WorkOverview key={JSON.stringify([user.employee_id, user.is_superadmin, user.revision, section, brandId])} user={user} brandId={brandId}
    section={section} selectBrand={id => setParams(id ? { brand_id: id } : {})}/>;
}
import type {WorkbenchBrand} from './TaskLaunch';
import {dispatchBlocked,taskTitle} from '../api/platformTasks';
import EmployeeTaskDetail from './EmployeeTaskDetail';
import ReviewScheduleCancellation,{ScheduledReviewDetails} from './ReviewSchedules';
import {HistoryItem, useReviewJobs} from './AnfJobHistory';
import type {Job} from '../api/anfBrowserJobs';
import {anfApplication} from '../api/anfReview';
import {readReviewCollection,type ReviewCollection} from '../api/reviewCollections';
import {useAuth} from '../auth/AuthProvider.jsx';
import {useBrowserRegistration} from './useBrowserRegistration';
import React,{useEffect,useRef,useState} from 'react';
import {ApiError,coreRequest} from '../api/core';
import DetailDrawer from '../admin/DetailDrawer';
import {dispatchLabel,platformTasksChanged,type DispatchRow,type DispatchPage,type TaskCounts} from '../api/platformTasks';
import {brandName,type Application,type Brand} from './catalog';

export function reviewBrandFor(id:string): Job['brand'] | null {
  if(id==='e4df136a99874a164cf5910e8f8921c9')return 'ANF';
  if(id==='ac21743329a6a4f80f7be4438c19c5ef')return 'HCO';
  return null;
}

const homeTabs = [['all','全部'],['pending','待执行'],['running','自动执行中'],['waiting','等待确认'],['failed','失败']] as const;
function taskAction(state:string){
  if(['CLAIMED','RUNNING','UPLOAD_PENDING','VALIDATING'].includes(state))return '查看进度';
  if(state==='FAILED')return '查看失败';
  if(state==='EXECUTION_COMPLETED')return '查看结果';
  return '查看详情';
}
const historyTabs = [['','全部'],['completed','已完成'],['failed','失败'],['unknown','结果待确认']] as const;
const unknownResult=(state:string)=>state==='UNKNOWN'||state==='OUTCOME_UNKNOWN';
const otherHistoryStatuses = [
  ['pending','待执行'],['running','执行中'],['waiting','等待确认'],
  ['cancelling','正在取消'],['cancelled','已取消或计划未派发'],['expired','已过期'],
] as const;

// A Core queue row alone does not identify the device. A missing list entry
// can also mean the job is on another page or the history lookup failed.
function ReviewDispatchState({row}:{row:DispatchRow}){
  const {user}=useAuth();
  const actorId=user?.employee_id;
  const [current,setCurrent]=useState<ReviewCollection>();
  const task=current && current.employee_id===actorId && current.task_id===row.task_id &&
    current.brand_id===row.brand_id && current.execution_id===row.execution_id && current.state===row.state ? current : undefined;
  const status=useBrowserRegistration(task,actorId);
  const resolved=Boolean(task?.start_status||status==='registered');
  useEffect(()=>{
    if(resolved||!actorId||!row.task_id||!row.execution_id)return;
    const controller=new AbortController();
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]);
    readReviewCollection({actorId,brandId:row.brand_id,view:'employee'},row.task_id,signal)
      .then(value=>{if(!controller.signal.aborted)setCurrent(value);})
      .catch(()=>{if(!controller.signal.aborted)setCurrent(undefined);});
    return ()=>controller.abort();
  },[row,actorId,resolved]);
  if(!task||(!task.start_status && task.execution_device!=='browser'))return <>待核对执行状态</>;
  if(task.execution_device!=='browser')return <>{dispatchLabel(row.state)}</>;
  if(status==='missing')return <>插件待登记</>;
  if(status==='registered')return <>{row.state==='SCHEDULED'?'已排期':'等待插件接单'}</>;
  return <>{status==='checking'?'核对登记中':'插件登记待核实'}</>;
}

export default function PlatformDispatches({brand,brands,apps,ready=true,planned=false,searchable=false,moduleId,focusRequest,reviewBrands}:{
  brand:string;brands:Brand[];apps:Application[];ready?:boolean;planned?:boolean;searchable?:boolean;moduleId?:string;focusRequest?:string;reviewBrands?:WorkbenchBrand[];
}) {
  const searchField=useRef<HTMLInputElement>(null);
  const focusedRequest=useRef<string|undefined>(undefined);
  useEffect(()=>{
    if(ready && searchable && focusRequest && focusedRequest.current!==focusRequest){
      searchField.current?.focus();
      focusedRequest.current=focusRequest;
    }
  },[focusRequest,ready,searchable]);
  const [application,setApplication]=useState('');
  const [status,setStatus]=useState('');
  const [searchInput,setSearchInput]=useState('');
  const [search,setSearch]=useState('');
  const [cursors,setCursors]=useState<string[]>([]);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const changed=()=>setRetry(value=>value+1);
    window.addEventListener(platformTasksChanged,changed);
    window.addEventListener('portal-anf-registered',changed);
    return ()=>{
      window.removeEventListener(platformTasksChanged,changed);
      window.removeEventListener('portal-anf-registered',changed);
    };
  },[]);
  useEffect(()=>{const visible=()=>{if(!document.hidden)setRetry(value=>value+1);};document.addEventListener('visibilitychange',visible);return()=>document.removeEventListener('visibilitychange',visible);},[]);
  const loadedScope=useRef('');
  const [page,setPage]=useState<DispatchPage|null>(null);
  const [error,setError]=useState('');
  const [counts,setCounts]=useState<TaskCounts>();
  const [detail,setDetail]=useState<{row:DispatchRow;button:HTMLButtonElement}>();

  // The all-brands workbench has already checked each brand's grants independently.
  function rowApps(row:DispatchRow) {
    if(reviewBrands)return reviewBrands.find(group=>group.brand.brand_id===row.brand_id)?.apps??[];
    return moduleId==='P4'&&brand&&row.brand_id!==brand?[]:apps;
  }
  const visibleApps=apps.filter(app=>(!moduleId || app.module_id===moduleId) && app.active && app.actions.includes('view'));
  const selectedApplication=visibleApps.some(app=>app.application_id===application)?application:'';
  const invalidFilter=application!==selectedApplication;
  const cursor=invalidFilter?'':cursors.at(-1)||'';
  const grants=JSON.stringify(visibleApps.map(a=>[a.application_id,a.revision,a.actions]).sort());
  const history=!moduleId && !planned && !searchable;
  const reviewBrand=reviewBrandFor(brand);
  function canReadReview(code:Job['brand']) {
    if(planned || !ready || (moduleId && moduleId!=='P4') || (application && application!==anfApplication))return false;
    const owner=brands.find(item=>reviewBrandFor(item.brand_id)===code && item.status==='ACTIVE');
    if(!owner || (brand && owner.brand_id!==brand))return false;
    const group=reviewBrands?.find(item=>item.brand.brand_id===owner.brand_id && item.brand.status==='ACTIVE');
    const scoped=brand ? visibleApps : group?.apps;
    return !!scoped?.some(app=>app.active && app.module_id==='P4' && app.application_id===anfApplication &&
      app.actions.includes('view') && app.actions.includes('execute') && app.actions.includes('file.upload'));
  }
  const readAF=canReadReview('ANF'), readHCO=canReadReview('HCO');
  const af=useReviewJobs(readAF?'ANF':null,retry);
  const hco=useReviewJobs(readHCO?'HCO':null,retry);
  const review=reviewBrand==='HCO'?hco:af;
  const reviewError=af.error||hco.error;
  const loadingReview=(readAF && !af.rows && !af.error)||(readHCO && !hco.rows && !hco.error);
  const reviewOwner=brands.find(b=>b.brand_id===brand);
  const brandLabel=reviewOwner ? brandName(reviewOwner) : '';
  // In the combined view Core owns pagination, filtering and counts. Only enrich matching rows.
  const jobs=(reviewBrand ? review.rows ?? [] : []).filter(job=>!search || [
    job.task_name, job.activity_id, brandLabel, job.brand==='ANF'?'AF':'HCO', job.brand, '活动复查','浏览器插件',
  ].some(value=>value.toLowerCase().includes(search.toLowerCase())));
  const stateOf=(job:Job)=>job.status==='QUEUED'?'pending':job.stage==='LOGIN_REQUIRED'?'waiting':job.status.toLowerCase();
  // Earlier browser jobs have neither a Core cursor nor a creation timestamp.
  // Retain their server order on page one, without counting linked executions twice.
  const standalone=jobs.filter(job=>!job.execution_id);
  const orphaned=page && !page.next_cursor && !status && !search && !cursor
    ? jobs.filter(job=>job.execution_id && !page.items.some(row=>row.execution_id===job.execution_id))
    : [];
  const reviewItems=cursor?[]:[...standalone.filter(job=>!status || stateOf(job)===status), ...orphaned];
  const otherStatus=otherHistoryStatuses.find(([value])=>value===status);
  const heading=moduleId?'该工作台的任务':searchable?'我的任务':planned?'待执行的计划':'我的平台派发记录';
  useEffect(()=>{
    if(!ready||error||!page)return;
    const running=page.items.some(row=>['QUEUED','CLAIMED','RUNNING','UPLOAD_PENDING','VALIDATING','WAITING_FOR_USER','AUTH_EXPIRED','CANCEL_REQUESTED','CLEANUP_PENDING'].includes(row.state));
    const delay=running?5000:page.items.some(row=>row.state==='SCHEDULED')?30000:0;
    if(!delay)return;
    const timer=window.setInterval(()=>{if(!document.hidden)setRetry(value=>value+1);},delay);
    return()=>window.clearInterval(timer);
  },[ready,error,page]);
  useEffect(()=>{
    // Keep the selection during authorization loading, but discard it when the refreshed directory removes it.
    if(ready && invalidFilter){setApplication('');setCursors([]);}
  },[ready,invalidFilter]);
  useEffect(()=>{
    const c=new AbortController();
    const q=new URLSearchParams();
    if(moduleId){q.set('module_id',moduleId);q.set('view','tasks');}
    if(brand) q.set('brand_id',brand);
    if(selectedApplication) q.set('application_id',selectedApplication);
    if(planned || status) q.set('status',planned?'scheduled':status);
    if(search) q.set('q',search);
    if(cursor) q.set('cursor',cursor);
    if(searchable){
      q.set('view','tasks');
      if(!cursor)q.set('include_counts','true');
    }
    const scope=JSON.stringify([ready,grants,q.toString()]);
    if(loadedScope.current!==scope){setDetail(undefined);setPage(null);setCounts(undefined);loadedScope.current=scope;}
    setError('');
    if(!ready || document.hidden){setCounts(undefined);return;}
    coreRequest<DispatchPage>('/me/platform-tasks?'+q,{signal:c.signal}).then(result=>{
      if(result.source!=='core_executions'||!Array.isArray(result.items)||planned && result.items.some(row=>row.state!=='SCHEDULED')) throw new Error();
      if(!c.signal.aborted){
        if(searchable && !cursor && homeTabs.every(([k])=>Number.isSafeInteger(result.counts?.[k]) && result.counts![k]>=0))
          setCounts(result.counts);
        setDetail(previous=>{
          if(!previous)return previous;
          const latest=result.items.find(item=>item.execution_id===previous.row.execution_id &&
            item.brand_id===previous.row.brand_id && item.application_id===previous.row.application_id && item.task_id===previous.row.task_id);
          if(!latest)return undefined;
          return latest.state===previous.row.state?previous:{...previous,row:latest};
        });
        setPage(result);
      }
    }).catch(e=>{
      if(!c.signal.aborted){setDetail(undefined);setPage(null);setCounts(undefined);setError(e instanceof ApiError && [401,403].includes(e.status)
        ? `当前账号无权查看此范围的${planned?'执行计划':'派发记录'}。` : `${planned?'执行计划':'派发记录'}暂时无法读取。`);}
    });
    return ()=>c.abort();
  },[brand,selectedApplication,status,search,cursor,retry,grants,ready,planned,searchable,moduleId]);
  function reset(){setPage(null);setCursors([]);setRetry(n=>n+1);}
  const applicationFilter=brand && !moduleId && visibleApps.length>0 ? <label className="dw-task-app-filter"><span className="dw-visually-hidden">应用</span><select aria-label="应用" value={selectedApplication} onChange={e=>{setApplication(e.target.value);reset();}}>
    <option value="">全部应用</option>{visibleApps.map(a=><option key={a.application_id} value={a.application_id}>{a.name}</option>)}</select></label> : null;
  return <>
  <section className={searchable?"dw-home-task-panel":"dw-workstation-list"} aria-label={heading}>
    {!history && <div className={searchable?"dw-queue-head":undefined}><div><h2>{planned ? '即将执行' : heading}</h2>
    {planned && <p>计划保存在中台。使用浏览器插件时，请保持电脑唤醒、Chrome 打开，并按任务要求登录。</p>}
    {searchable && <p>系统自动执行；只把需要你关注的事项放在这里。</p>}
    </div>{searchable && <form className="dw-queue-tools" role="search" aria-label="搜索派发记录" onSubmit={event=>{
      event.preventDefault();
      const value=searchInput.trim();
      setSearchInput(value);setSearch(value);reset();
    }}>
      {applicationFilter}
      <input id="dw-home-task-search" ref={searchField} type="search" aria-label="任务编号、执行编号或品牌" placeholder="搜索任务或品牌"
        value={searchInput} maxLength={100} disabled={!ready} onChange={event=>{const value=event.target.value;setSearchInput(value);setSearch(value.trim());setCursors([]);}}/>
      <button className="dw-submit-search dw-button" type="submit" disabled={!ready}>搜索</button>
      <button className="dw-button" type="button" disabled={!ready} onClick={()=>{
        setSearchInput('');setSearch('');setStatus('');reset();
      }}>重置</button>
    </form>}</div>}
    {!searchable && applicationFilter}
    {searchable && <div className="dw-home-task-tabs" role="group" aria-label="任务状态">
      {homeTabs.map(([key,label])=><button type="button" key={key} aria-pressed={(status || 'all')===key}
        onClick={()=>{setStatus(key==='all'?'':key);reset();}}>{label} <span className="dw-tab-count">{counts && (!brand || (!loadingReview && !reviewError)) ? counts[key]+standalone.filter(job=>key==='all'||stateOf(job)===key).length : '—'}</span></button>)}
    </div>}
    {history && <>
      <div className="dw-home-task-tabs" role="group" aria-label="执行记录状态">
        {historyTabs.map(([value,label])=><button key={value} type="button" aria-pressed={status===value}
          onClick={()=>{setStatus(value);reset();}}>{label}</button>)}
      </div>
      <details>
        <summary>{otherStatus ? '其他状态 · '+otherStatus[1] : '其他状态'}</summary>
        <label>其他任务状态 <select value={otherStatus?.[0] ?? ''} onChange={event=>{setStatus(event.target.value);reset();}}>
          <option value="">请选择状态</option>
          {otherHistoryStatuses.map(([value,label])=><option key={value} value={value}>{label}</option>)}
        </select></label>
      </details>
    </>}
    {!moduleId && !searchable && <button className="dw-button" onClick={reset}>{planned?'刷新执行计划':'刷新派发记录'}</button>}
    {loadingReview && <p role="status">正在读取插件任务…</p>}
    {reviewError && <p role="alert">{reviewError}</p>}
    {!ready?<p role="status">正在核对品牌授权…</p>:!invalidFilter&&error?<p role="alert">{error}</p>:invalidFilter||!page?<p role="status">{planned?'正在读取执行计划…':'正在读取派发记录…'}</p>
    :!loadingReview && !reviewError && page.items.length===0 && !reviewItems.length?<p>{planned?'当前可见范围没有待执行计划。':search?'没有符合搜索条件的派发记录。':status?'没有符合当前状态的派发记录。':'当前可见范围没有平台派发记录。'}</p>:null}
    {ready && !invalidFilter && (reviewItems.length>0 || !!page?.items.length) &&
      <ul className="dw-task-list">
        {reviewItems.map(job=><HistoryItem key={job.brand+':'+job.preparation_id} linked={!!job.execution_id} job={job} refresh={review.refresh} brandLabel={brandLabel}/>)}
        {page?.items.map(row=>{
        const owner=brands.find(b=>b.brand_id===row.brand_id);
        const task = taskTitle(row);
        const brandLabel = owner ? brandName(owner) : row.brand_id;
        const app = rowApps(row).find(app=>app.application_id===row.application_id);
        const appLabel = app?.name || (row.application_id===anfApplication?'活动复查':row.application_id);
        const isReview = app?.module_id==='P4' || row.application_id===anfApplication || moduleId==='P4';
        const createdAt = Number.isFinite(Date.parse(row.created_at))
          ? new Date(row.created_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}) : undefined;
        const code=reviewBrandFor(row.brand_id);
        const source=code==='HCO'?hco:af;
        const browserCandidate=code && row.application_id===anfApplication && row.execution_device!=='employee' &&
          (code==='HCO'?readHCO:readAF);
        const waitingForReport=!!browserCandidate && !source.rows && !source.error;
        const linked=browserCandidate && source.rows?.find(job=>job.brand===code &&
          (brand || (job.status==='COMPLETED' && row.state==='EXECUTION_COMPLETED')) &&
          job.execution_id===row.execution_id && job.preparation_id===row.task_id);
        const uncertain=unknownResult(row.state);
        if(linked && !uncertain && (linked.status!=='QUEUED'||row.state==='QUEUED') &&
          !['SCHEDULED','CANCELLED','EXPIRED','CANCEL_REQUESTED','CLEANUP_PENDING'].includes(row.state))
          return <HistoryItem key={row.execution_id+':'+linked.preparation_id} linked job={linked} refresh={source.refresh} brandLabel={brandLabel} createdAt={createdAt}/>;
        const blocked=dispatchBlocked(row);
        const pendingReview=!linked && row.application_id===anfApplication && (row.state==='QUEUED'||row.state==='SCHEDULED');
        const label=pendingReview ? waitingForReport?'待核对执行状态':<ReviewDispatchState row={row}/> :
          blocked?'计划未派发':uncertain?'结果待确认':isReview && row.state==='EXECUTION_COMPLETED'?'待查看结论':dispatchLabel(row.state);
        const metadata = <dl className="dw-dispatch-detail"><dt>执行编号</dt><dd>{row.execution_id}</dd>
          <dt>品牌</dt><dd>{brandLabel}</dd><dt>应用</dt><dd>{appLabel}</dd>
          <dt>创建时间（北京时间）</dt><dd>{createdAt ?? '未提供'}</dd></dl>;
        if(!planned)return <li key={row.execution_id} className="dw-home-task-row">
          <div><strong>{task}</strong><small>{brandLabel} · {appLabel}{row.application_id===anfApplication &&
            (linked || row.execution_device==='browser' ? ' · 浏览器插件' : row.execution_device==='employee' ? ' · 员工机' : '')}
            {createdAt && (row.application_id===anfApplication ? <> · 创建于 {createdAt}</> : history && <> · {createdAt}</>)}
            {isReview && row.state==='EXECUTION_COMPLETED' && <> · <span>执行结束</span></>}</small>
            {history && <details className="dw-history-metadata"><summary>执行信息</summary>{metadata}</details>}
          </div>
          <span className="dw-task-state" data-tone={row.state==='FAILED'?'red':row.state==='EXECUTION_COMPLETED'?(isReview?'amber':'green'):
            pendingReview||blocked||uncertain||['WAITING_FOR_USER','AUTH_EXPIRED','EXPIRED'].includes(row.state)?'amber':'blue'}>{label}</span>
          <button type="button" className="dw-button" aria-haspopup="dialog" disabled={waitingForReport && row.state==='EXECUTION_COMPLETED'}
            onClick={event=>setDetail({row,button:event.currentTarget})}>{taskAction(row.state)}</button>
        </li>;
        const scheduledAt = row.scheduled_for && Number.isFinite(Date.parse(row.scheduled_for))
          ? new Date(row.scheduled_for).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}) : null;
        return <li key={row.execution_id}><details className="dw-planned-task">
          <summary className="dw-plan-list-row">
            {scheduledAt ? <time dateTime={row.scheduled_for}>{scheduledAt}</time> : <span>暂无已核实的计划时间</span>}
            <span><strong>{task}</strong><small>{brandLabel} · {appLabel}</small></span>
            <span className="dw-task-state">{label}</span>
          </summary>
          {metadata}
          {isReview&&<ScheduledReviewDetails row={row}/>}
          {scheduledAt&&row.task_id&&isReview&&<ReviewScheduleCancellation key={row.execution_id} row={row}/>}
        </details></li>;
      })}</ul>}
    {ready && detail && <DetailDrawer title={taskAction(detail.row.state)} closeLabel="关闭任务详情" trigger={detail.button} onClose={()=>setDetail(undefined)}>
      <EmployeeTaskDetail key={detail.row.execution_id} row={detail.row} brands={brands} apps={rowApps(detail.row)}/>
    </DetailDrawer>}
    {ready && cursor && <button className="dw-button" onClick={()=>{setPage(null);setCursors(list=>list.slice(0,-1));}}>上一页</button>}
    {ready && !invalidFilter && page?.next_cursor && <button className="dw-button" onClick={()=>{setCursors([...cursors,page.next_cursor!]);setPage(null);}}>下一页</button>}
  </section>
  </>;
}

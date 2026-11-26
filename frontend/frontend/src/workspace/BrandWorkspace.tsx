import PilotReview from './PilotReview';
import BioreReview from './BioreReview';
import { bioreApp, bioreBrand } from '../api/p4';
import React, { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, coreAll, coreRequest } from '../api/core';
import { readBrandMembership } from '../api/management';
import { useAuth } from '../auth/AuthProvider.jsx';
import UiIcon from '../ui/UiIcon.jsx';
import BrandLogo, { hasBrandArtwork } from '../ui/BrandLogo.jsx';
import type { Brand, Application, Permissions } from './catalog';
import { applicationPath, brandName, modules } from './catalog';

type DirectoryState = { scope:string; status:'loading'|'error'|'success'; error:string; brands:Brand[] };
type AuthorizationState = { scope:string; status:'loading'|'error'|'success'; error:string; apps:Application[]; permission:Permissions|null; membershipEffective:boolean };

function useDirectory(path: string | null, retry: number, denied: boolean, reportDenial: (error: unknown) => void) {
  const scope = JSON.stringify([path, retry]);
  const pending: DirectoryState = {scope,status:'loading',error:'',brands:[]};
  const [directory, setDirectory] = useState<DirectoryState>(pending);
  useEffect(() => {
    setDirectory({scope,status:'loading',error:'',brands:[]});
    if (!path || denied) return;
    const controller = new AbortController();
    coreAll<Brand>(path, controller.signal).then(brands => {
      if (!controller.signal.aborted) setDirectory({scope,status:'success',error:'',brands:brands.filter(brand => brand.status === 'ACTIVE')});
    }).catch(error => {
      if (controller.signal.aborted) return;
      reportDenial(error);
      setDirectory({scope,status:'error',error:error.message,brands:[]});
    });
    return () => controller.abort();
  }, [path, retry, denied, scope, reportDenial]);
  return !denied && directory.scope === scope ? directory : pending;
}

type WorkspacePreferences = { initialQuery?: string; onQueryChange?: (query: string) => void };

export default function BrandWorkspace(preferences: WorkspacePreferences) {
  const { user } = useAuth();
  if (!user) return null;
  const isAdmin = user.is_superadmin === true;
  return <Workspace key={JSON.stringify([user.employee_id, isAdmin])} employeeId={user.employee_id} isAdmin={isAdmin} {...preferences}/>;
}

function Workspace({employeeId, isAdmin, initialQuery = '', onQueryChange}: {employeeId:string; isAdmin:boolean} & WorkspacePreferences) {
  const { brandId = '', applicationId } = useParams();
  const [searchParams] = useSearchParams();
  const openTask = searchParams.get('task_id');
  const navigate = useNavigate();
  const [retry,setRetry] = useState(0);
  const [query, setQuery] = useState(initialQuery);
  const [showDirectory, setShowDirectory] = useState(true);
  const [denial, setDenial] = useState<{retry:number; message:string} | null>(null);
  const denied = denial?.retry === retry;
  const reportDenial = useCallback((error: unknown) => {
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
      setDenial({retry,message:error.message});
    }
  },[retry]);
  const directoryPath = isAdmin ? '/admin/brands' : '/brands';
  const keyword = query.trim();
  const directory = useDirectory(directoryPath,retry,denied,reportDenial);
  const search = useDirectory(keyword ? `${directoryPath}?${new URLSearchParams({q:keyword})}` : null,retry,denied,reportDenial);
  const listing = keyword ? search : directory;
  const authorizationScope = JSON.stringify([brandId,retry]);
  const pending:AuthorizationState = {scope:authorizationScope,status:brandId?'loading':'success',error:'',apps:[],permission:null,membershipEffective:false};
  const [authorization, setAuthorization] = useState<AuthorizationState>(pending);
  useEffect(() => {
    setAuthorization({scope:authorizationScope,status:brandId?'loading':'success',error:'',apps:[],permission:null,membershipEffective:false});
    if (denied) return;
    const controller = new AbortController();
    if (brandId) Promise.all([
      coreAll<Application>(`/applications?brand_id=${encodeURIComponent(brandId)}`,controller.signal),
      coreRequest<Permissions>(`/me/permissions?brand_id=${encodeURIComponent(brandId)}`,{signal:controller.signal}),
      isAdmin ? readBrandMembership(employeeId,brandId,controller.signal) : null
    ]).then(([apps,permission,membership]) => {
      if (!controller.signal.aborted) {
        if(permission.brand_id!==brandId || permission.employee_id!==employeeId || !Array.isArray(permission.permissions)) throw new Error('授权响应与当前员工或品牌不一致，已拒绝显示。');
        setAuthorization({scope:authorizationScope,status:'success',error:'',apps,permission,membershipEffective:!isAdmin || membership?.effective === true});
      }
    }).catch(error => {
      if (controller.signal.aborted) return;
      reportDenial(error);
      controller.abort();
      setAuthorization({scope:authorizationScope,status:'error',error:error.message,apps:[],permission:null,membershipEffective:false});
    });
    return () => controller.abort();
  },[brandId,employeeId,isAdmin,authorizationScope,denied,reportDenial]);
  const state = !denied && authorization.scope === authorizationScope ? authorization : pending;
  const current = directory.brands.find(b=>b.brand_id===brandId);
  const allowedActions = (app: Application) => state.permission?.permissions
    .filter(permission => permission.module_id === app.module_id && permission.application_id === app.application_id && app.actions.includes(permission.action))
    .map(permission => permission.action) ?? [];
  const availableApps = state.membershipEffective ? state.apps.filter(app => app.active === true && Array.isArray(app.actions) && allowedActions(app).length > 0) : [];
  const isBioreReview = (app: Application) => brandId === bioreBrand && app.module_id === 'P4' && app.application_id === bioreApp;
  const isPilotReview = (app: Application) => app.module_id === 'P4' &&
    ['p4-anf-hco-review', 'p4-bape-price-verification'].includes(app.application_id);
  const isDailyPilot = (app: Application) => brandId === bioreBrand &&
    app.module_id === 'P1' && app.application_id === 'p1-biore-daily-report';
  const selectedApp = availableApps.find(app => app.application_id === applicationId);
  const availableModules = Object.entries(modules).filter(([id]) => availableApps.some(app => app.module_id === id));
  const directoryEmpty = directory.status === 'success' && directory.brands.length === 0;
  const directoryError = denied ? denial.message : listing.status === 'error' ? listing.error : '';
  const directoryFeedback = directoryError
    ? <div className="portal-load-error" role="alert"><p>{directoryError}</p><button type="button" onClick={()=>setRetry(n=>n+1)}>重新读取品牌</button></div>
    : listing.status === 'loading' ? <p role="status">正在加载品牌目录…</p> : null;
  return <section className="space-workbench" aria-labelledby="workspace-title">
    <div className="workspace-toolbar">
      <button type="button" className="workspace-sidebar-toggle" aria-controls="workspace-brand-directory"
        aria-expanded={showDirectory} aria-label={showDirectory ? '收起品牌目录' : '展开品牌目录'}
        onClick={() => setShowDirectory(open => !open)}>
        <UiIcon name="sidebar" />
      </button>
      <nav className="workspace-breadcrumb" aria-label="当前位置">
        {current ? <><Link to="/brands">品牌工作台</Link><span aria-hidden="true">/</span>
          {selectedApp ? <><Link to={`/brands/${encodeURIComponent(brandId)}`}>{brandName(current)}</Link><span aria-hidden="true">/</span><span aria-current="page">{selectedApp.name}</span></>
            : <span aria-current="page">{brandName(current)}</span>}</> :
          <span aria-current="page">品牌工作台</span>}
      </nav>
    </div>
    <div className="space-workbench-grid" data-directory-open={showDirectory}>
    <aside id="workspace-brand-directory" hidden={!showDirectory} className="space-panel workspace-directory" aria-labelledby="workspace-directory-title">
      <div className="workspace-directory-heading">
        <h2 id="workspace-directory-title">{keyword ? '搜索结果' : '品牌目录'}</h2>
        {listing.status === 'success' && <span>{listing.brands.length} 个品牌</span>}
      </div>
      <input className="space-search" type="search" aria-label="搜索品牌" placeholder="搜索品牌" value={query} onChange={event => {
        const value=event.target.value;
        setQuery(value);
        onQueryChange?.(value);
      }} />
      {listing.brands.length > 0 && <div className="space-brand-list">{listing.brands.map(brand => <button type="button" key={brand.brand_id} aria-label={`选择品牌：${brandName(brand)}`} aria-pressed={brand.brand_id === brandId} onClick={()=>navigate(`/brands/${encodeURIComponent(brand.brand_id)}`)}>
        {hasBrandArtwork(brand.brand_id,brandName(brand)) && <span className="workspace-logo"><BrandLogo code={brand.brand_id} name={brandName(brand)} label={undefined} layout={undefined}/></span>}
        <span className="workspace-brand-name">{brandName(brand)}</span>
      </button>)}</div>}
      {showDirectory && directoryFeedback}
      {!listing.brands.length && listing.status === 'success' && !directoryEmpty && <p role="status">没找到匹配的品牌，试试其他关键词。</p>}
    </aside>
    <div className="workspace-main" data-biore-review={!!selectedApp && isBioreReview(selectedApp)}>
    <h1 id="workspace-title">品牌工作台</h1>
    <div className="space-panel workspace-content">
    {!showDirectory && directoryFeedback}
    {directoryEmpty && <div className="workspace-empty">
      <p role="status">{isAdmin ? '暂无已启用品牌。' : '暂无已授权品牌，请联系管理员。'}</p>
      {isAdmin && <Link className="workspace-manage-link" to="/admin/brands">前往品牌管理 <UiIcon name="arrow"/></Link>}
    </div>}
    {!brandId && directory.status === 'success' && !directoryEmpty && <div className="workspace-empty" role="status">
      <strong>选择品牌</strong><p>打开品牌目录，选择要查看资料和应用的品牌。</p>
    </div>}
    {brandId && !denied && directory.status === 'success' && !directoryEmpty && !current && <p role="status">品牌不在当前可见目录中。</p>}
    {current && <div className="workspace-current">
      {hasBrandArtwork(current.brand_id,brandName(current)) && <span className="workspace-logo"><BrandLogo code={current.brand_id} name={brandName(current)} label={undefined} layout={undefined}/></span>}
      <h2>{brandName(current)}</h2>
      {state.status === 'success' && <span>授权版本 {state.permission?.authorization_revision}</span>}
    </div>}
    {isAdmin && current && <>
      <details className="workspace-brand-profile">
        <summary>品牌资料</summary>
        <dl>
        <dt>品牌编号</dt><dd>{current.brand_id}</dd>
        <dt>官方名称</dt><dd>{current.official_name || '未填写'}</dd>
        <dt>品牌别名</dt><dd>{current.aliases?.join('、') || '未填写'}</dd>
        <dt>品牌状态</dt><dd>已启用</dd>
        {current.verification_status && <><dt>核验状态</dt><dd>{current.verification_status === 'VERIFIED' ? '已核验' : '待核验'}</dd></>}
        <dt>资料版本</dt><dd>{current.revision}</dd>
        <dt>授权代次</dt><dd>{current.access_epoch}</dd>
        </dl>
      </details>
      <Link className="workspace-manage-link" to="/admin/brands">查看品牌管理 <UiIcon name="arrow"/></Link>
    </>}
    {!denied && brandId && state.status === 'loading' && <p role="status">正在加载授权目录…</p>}
    {state.status === 'error' && <div className="portal-load-error" role="alert"><p>{state.error}</p><button onClick={()=>setRetry(n=>n+1)}>重新读取授权</button></div>}
    {brandId && current && state.status === 'success' && <>
      {!availableApps.length && <div className="workspace-empty" role="status">
        <UiIcon name="lock"/>
        <div><strong>暂无可用应用</strong><p>{isAdmin ? '品牌已启用，当前账号尚未配置该品牌业务权限。' : '该品牌暂无已开通且获授权的应用。'}</p></div>
      </div>}
      {applicationId && !selectedApp && <p role="alert">应用不存在、未开通或当前员工无权访问。</p>}
      {selectedApp && (isBioreReview(selectedApp)
        ? <BioreReview key={authorizationScope} employee={employeeId}
            canCreate={allowedActions(selectedApp).includes('execute')} onDenied={reportDenial}/>
        : isPilotReview(selectedApp)
        ? <PilotReview key={JSON.stringify([authorizationScope,selectedApp.application_id,openTask])}
            brandId={brandId} applicationId={selectedApp.application_id} employeeId={employeeId}
            canCreate={allowedActions(selectedApp).includes('execute')} openTask={openTask}/>
        : isDailyPilot(selectedApp)
        ? <a href={`/p1/${encodeURIComponent(brandId)}/${encodeURIComponent(selectedApp.application_id)}/`}>打开碧柔日报</a>
        : <div className="workbench-empty">
            <h3>{selectedApp.name}</h3><p>此应用尚未接入业务后端。入口授权已读取，业务功能未完成。</p>
            <p>可用操作：{allowedActions(selectedApp).join('、')}</p>
            <button onClick={()=>navigate(`/brands/${encodeURIComponent(brandId)}`)}>返回品牌空间</button>
          </div>)}
      {!applicationId && availableModules.map(([id,name])=><section key={id} className="workspace-module">
        <h3>{id} · {name}</h3>
        <ul className="workspace-app-list">
          {availableApps.filter(app=>app.module_id===id).map(app=><li key={app.application_id}>
            <span><b>{app.name}</b><small>{isBioreReview(app) || isPilotReview(app) ? '复查任务' : isDailyPilot(app) ? '单日报' : '业务后端待接入'}</small></span>
            <button type="button" onClick={()=>navigate(applicationPath(brandId,app.application_id))}>查看应用入口</button>
          </li>)}
        </ul>
      </section>)}
    </>}
    </div>
    </div>
    </div>
  </section>;
}

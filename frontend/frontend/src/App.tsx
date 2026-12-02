import React, { useEffect, useRef, useState } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth/AuthProvider.jsx';
import LoginPage from './auth/LoginPage.jsx';
import InternalShell from './layout/InternalShell.jsx';
import UiIcon from './ui/UiIcon.jsx';
import DownloadsPage from './pages/DownloadsPage.jsx';
import AssetsPage from './pages/AssetsPage.jsx';
import HeroPage from './pages/HeroPage.jsx';
import BrandWorkspace from './workspace/BrandWorkspace';
import PilotHandoffPage from './workspace/PilotHandoffPage';
import { clearPilotLogin, parsePilotHandoff, pendingPilotLoginPath, pilotConnectPath, rememberPilotLogin } from './workspace/pilotHandoff';
import AdminPage from './admin/AdminPage';
import { OperationGuard } from './admin/OperationGuard';
import OperationReceiptsPage from './admin/OperationReceiptsPage';
import { operationReceiptsEnabled } from './api/operations';
import { coreAll } from './api/core';
import { legacyRoute, type Brand } from './workspace/catalog';
import './portal.css';
import './layout/portal-daylight.css';

import EmployeeWorkspace from './workspace/EmployeeWorkspace';
import { clearReviewLogin, pendingReviewLogin } from './workspace/reviewNavigation';
import StationCockpit from './admin/StationCockpit';

function DownloadWorkspace() {
  const [brands,setBrands] = useState<Brand[]>([]);
  const [loading,setLoading] = useState(true);
  const [error,setError] = useState('');
  const [retry,setRetry] = useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    coreAll<Brand>('/brands',controller.signal)
      .then(items=>{if(!controller.signal.aborted)setBrands(items);})
      .catch(()=>{if(!controller.signal.aborted)setError('品牌目录暂时无法读取。');})
      .finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return ()=>controller.abort();
  },[retry]);
  function retryDirectory(){
    setError('');
    setLoading(true);
    setRetry(n=>n+1);
  }
  return <DownloadsPage spaceTheme available={false} initialCatalog={brands.map(b=>({code:b.brand_id,name:b.name,tools:[]}))}
    directoryLoading={loading} directoryError={error} onRetryDirectory={retryDirectory}/>;
}
function AuthenticatedApplication() {
  const auth=useAuth();
  const location=useLocation();
  const navigate=useNavigate();
  const workspace=useRef({scope:'',query:'',brandPath:'/brands'});
  const scope=JSON.stringify([auth.user?.employee_id,auth.user?.is_superadmin === true]);
  useEffect(()=>{
    if(workspace.current.scope !== scope) workspace.current={scope,query:'',brandPath:'/brands'};
    const brandPath=location.pathname.match(/^\/brands\/[^/]+/)?.[0];
    if(brandPath || location.pathname === '/brands') workspace.current.brandPath=brandPath || '/brands';
  },[scope,location.pathname]);
  useEffect(()=>{const old=legacyRoute(location.hash);if(old) navigate(old,{replace:true});},[location.hash,navigate]);
  useEffect(()=>{window.scrollTo?.(0,0);},[location.pathname]);
  const connectingPilot = location.pathname === pilotConnectPath;
  useEffect(() => {
    if (auth.status !== 'authenticated') return;
    if (connectingPilot) clearPilotLogin();
    if (location.pathname !== '/' && location.pathname !== '/login') clearReviewLogin();
  }, [connectingPilot, auth.status, location.pathname]);
  if(auth.status==='booting' || auth.status==='anonymous' || auth.status==='error') {
    return <LoginPage beforeLogin={connectingPilot ? () => rememberPilotLogin(location.hash) : clearPilotLogin}/>;
  }
  const landing = auth.user?.is_superadmin ? '/admin/cockpit' : '/workspace';
  if(location.pathname==='/home') return <Navigate to={landing} replace/>;
  if(location.pathname==='/login') return <Navigate to={pendingReviewLogin(auth.user?.employee_id) ?? landing} replace/>;
  if(location.pathname==='/' && !legacyRoute(location.hash)) return <Navigate to={pendingPilotLoginPath() ?? pendingReviewLogin(auth.user?.employee_id) ?? landing} replace/>;
  if (/^\/(workspace|admin\/cockpit)(?:\/|$)/.test(location.pathname) && auth.user) {
    const denied = <section className="workbench-empty" role="alert">当前员工无系统管理权限。 <Link to="/workspace">返回工作总览</Link></section>;
    return <Routes>
      <Route path="/workspace/:section?" element={<EmployeeWorkspace key={scope} user={auth.user}/>}/>
      <Route path="/admin/cockpit/:section?" element={auth.user.is_superadmin ? <StationCockpit key={scope} user={auth.user}/> : denied}/>
      <Route path="*" element={<Navigate to={landing} replace/>}/>
    </Routes>;
  }
  const page=location.pathname==='/welcome' ? 'hero' : location.pathname.startsWith('/brands') ? 'workbench' : location.pathname.startsWith('/admin') ? 'admin' : location.pathname.slice(1);
  const receiptsEnabled = operationReceiptsEnabled();
  const admin = auth.user?.is_superadmin === true;
  const previousWorkspace=workspace.current.scope === scope ? workspace.current : null;
  const workspaceProps={initialQuery:previousWorkspace?.query || '',onQueryChange:(query:string)=>{workspace.current.query=query;}};
  const destinations:Record<string,string>={hero:'/welcome',workspace:'/workspace',workbench:previousWorkspace?.brandPath || '/brands',downloads:'/downloads',admin:'/admin/cockpit',operations:'/operations'};
  return <InternalShell key={auth.user?.employee_id} page={page} isAdmin={admin} receiptsEnabled={receiptsEnabled} onNavigate={(next:string)=>navigate(destinations[next] || '/brands')}>
    <Routes>
      <Route path="/" element={null}/>
      <Route path="/welcome" element={<HeroPage key={scope} onEnter={()=>navigate(workspace.current.brandPath)}/>}/>
      <Route path="/brands" element={<BrandWorkspace {...workspaceProps}/>}/>
      <Route path="/brands/:brandId" element={<BrandWorkspace {...workspaceProps}/>}/>
      <Route path="/brands/:brandId/applications/:applicationId" element={<BrandWorkspace {...workspaceProps}/>}/>
      <Route path="/downloads" element={<DownloadWorkspace/>}/>
      <Route path={pilotConnectPath} element={<PilotHandoffPage key={location.hash} handoff={parsePilotHandoff(location.hash)}/>}/>
      <Route path="/assets" element={<Navigate to={admin ? '/admin/assets' : '/brands'} replace/>}/>
      <Route path="/admin" element={<Navigate to="/admin/cockpit" replace/>}/>
      <Route path="/admin/:section" element={<AdminRoute/>}/>
      {receiptsEnabled && auth.user && <Route path="/operations" element={<OperationReceiptsPage key={auth.user.employee_id} employeeId={auth.user.employee_id}/>}/>}
      <Route path="*" element={<section className="workbench-empty"><h2>页面不存在</h2><button onClick={()=>navigate('/brands')}>返回品牌工作空间</button></section>}/>
    </Routes>
  </InternalShell>;
}
const adminGroups = [
  ['使用与日志', { audit:'操作审计', statistics:'使用统计' }],
  ['品牌与项目', { brands:'品牌管理', applications:'应用目录' }],
  ['账号与权限', { employees:'员工管理', roles:'角色模板', grants:'员工授权' }],
  ['数据与资源', { assets:'数据与图片', files:'文件访问', automation:'自动化资源', warehouse:'受控数仓' }],
] as const;
function AdminRoute(){
  const {user}=useAuth();
  const location=useLocation();
  const [showMenu,setShowMenu]=useState(true);
  if(!user?.is_superadmin) return <section className="workbench-empty" role="alert">当前员工无系统管理权限。</section>;
  const section = location.pathname.split('/').at(-1) || 'audit';
  const currentGroup = adminGroups.find(([, sections]) => Object.hasOwn(sections, section)) || adminGroups[0];
  const sectionTitle = Object.entries(currentGroup[1]).find(([id]) => id === section)?.[1] || '管理中台';
  return <section className="space-admin">
    <div className="workspace-toolbar">
      <button type="button" className="workspace-sidebar-toggle" aria-controls="admin-workspace-menu"
        aria-expanded={showMenu} aria-label={showMenu ? '收起管理菜单' : '展开管理菜单'} onClick={()=>setShowMenu(open=>!open)}>
        <UiIcon name="sidebar"/>
      </button>
      <nav className="workspace-breadcrumb" aria-label="当前位置">
        <Link to="/admin/audit">管理中台</Link><span aria-hidden="true">/</span><span aria-current="page">{sectionTitle}</span>
      </nav>
    </div>
    <div className="space-admin-grid" data-directory-open={showMenu}>
      <nav id="admin-workspace-menu" className="space-admin-sidebar" aria-label="管理工作区" hidden={!showMenu}>
        {adminGroups.map(([label, sections]) => <details key={label} className="space-admin-nav-group" open={currentGroup[0]===label}>
          <summary>{label}</summary>
          {Object.entries(sections).map(([id,name]) => <Link key={id} to={`/admin/${id}`} aria-current={section === id ? 'page' : undefined}>{name}</Link>)}
        </details>)}
      </nav>
      <div className="space-admin-content">
        <h1>{sectionTitle}</h1>
        {section === 'assets' ? <AssetsPage selected="" services={{}} onRetry={()=>{}}/> : <AdminPage section={section}/>}
      </div>
    </div>
  </section>;
}
class ErrorBoundary extends React.Component<{children:React.ReactNode},{failed:boolean}> {
  state={failed:false};
  static getDerivedStateFromError(){return {failed:true};}
  render(){return this.state.failed ? <main className="workbench-empty" role="alert"><h1>页面暂不可用</h1><p>未自动重放任何操作，请重新打开入口并核对结果。</p><a href="/">重新打开中台</a></main> : this.props.children;}
}
function GuardedApplication(){
  const navigate = useNavigate();
  return <OperationGuard navigateToOperations={() => navigate('/operations')}><AuthenticatedApplication/></OperationGuard>;
}
export default function App(){return <ErrorBoundary><BrowserRouter><AuthProvider><GuardedApplication/></AuthProvider></BrowserRouter></ErrorBoundary>;}

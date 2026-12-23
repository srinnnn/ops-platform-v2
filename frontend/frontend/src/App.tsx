import AdminDetailWorkspace from './admin/AdminDetailWorkspace';
import {listenForBrowserReviews} from './api/anfReviewDispatch';
import React, { useEffect } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation, useNavigate, useParams } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth/AuthProvider.jsx';
import LoginPage from './auth/LoginPage.jsx';
import { OperationGuard } from './admin/OperationGuard';
import OperationReceiptsPage from './admin/OperationReceiptsPage';
import { operationReceiptsEnabled } from './api/operations';
import { legacyRoute } from './workspace/catalog';
import {pendingLocalPreparationLogin} from './workspace/reviewNavigation';
import {ReviewResultPage,rememberReviewResult,pendingReviewResult} from './workspace/EmployeeReviewProgress';
import PilotHandoffPage from './workspace/PilotHandoffPage';
import {parsePilotHandoff,rememberPilotLogin,pendingPilotLoginPath,clearPilotLogin} from './workspace/pilotHandoff';
import './portal.css';
import './layout/portal-daylight.css';

import EmployeeWorkspace from './workspace/EmployeeWorkspace';
import EmployeeClientDownload from './downloads/EmployeeClientDownload';
import {rememberDeviceBindingLogin,pendingDeviceBindingLogin,clearResumedDeviceBinding} from './downloads/deviceBindingNavigation';
import StationCockpit from './admin/StationCockpit';
import {registeredReviewTool} from './workspace/reviewEnrollment';

function releasedHandoff(hash:string) {
  const value=parsePilotHandoff(hash);
  return value&&(value.application_id==='p4-anf-hco-review'&&
    ['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef'].includes(value.brand_id)
      ||registeredReviewTool(value.brand_id,value.application_id))?value:null;
}

function LegacyBrandEntry() {
  const {brandId,applicationId}=useParams();
  const {search,hash}=useLocation();
  const query=new URLSearchParams(search);
  if(brandId)query.set('brand_id',brandId);
  if(applicationId)query.set('application_id',applicationId);
  return <Navigate replace to={{pathname:'/workspace/apps',search:query.toString(),hash}}/>;
}
function AuthenticatedApplication() {
  const auth=useAuth();
  const location=useLocation();
  const navigate=useNavigate();
  useEffect(() => {
    if (auth.status === 'authenticated' && auth.user?.employee_id) return listenForBrowserReviews();
  }, [auth.status, auth.user?.employee_id]);
  const scope=JSON.stringify([auth.user?.employee_id,auth.user?.is_superadmin,auth.user?.revision]);
  useEffect(()=>{const old=legacyRoute(location.hash);if(old) navigate(old,{replace:true});},[location.hash,navigate]);
  useEffect(()=>{window.scrollTo?.(0,0);},[location.pathname]);
  useEffect(()=>{if(auth.status==='authenticated')clearResumedDeviceBinding(location.pathname,location.search,location.hash);},[auth.status,location.pathname,location.search,location.hash]);
  useEffect(()=>{if(auth.status==='authenticated'&&location.pathname==='/p4/connect')clearPilotLogin();},[auth.status,location.pathname,location.hash]);
  useEffect(()=>{if(auth.status==='authenticated' && location.pathname==='/workspace/review-result')rememberReviewResult('');},[auth.status,location.pathname]);
  if(auth.status==='booting' || auth.status==='anonymous' || auth.status==='error') {
    return <LoginPage beforeLogin={()=>{
      if(location.pathname==='/workspace/review-result')rememberReviewResult(location.search);
      rememberDeviceBindingLogin(location.pathname,location.search,location.hash);
      if(location.pathname==='/p4/connect'&&releasedHandoff(location.hash))rememberPilotLogin(location.hash);
    }}/>;
  }
  const resume=import.meta.env.MODE==='local-biore'?pendingLocalPreparationLogin(auth.user?.employee_id):null;
  const pendingPilot=pendingPilotLoginPath();
  const pilotResume=pendingPilot&&releasedHandoff(pendingPilot.slice(pendingPilot.indexOf('#')))?pendingPilot:null;
  const landing=pendingDeviceBindingLogin() ?? pilotResume ?? pendingReviewResult() ?? resume?.to ?? (auth.user?.is_superadmin ? '/admin/cockpit' : '/workspace');
  if(location.pathname==='/home') return <Navigate to={landing} state={resume?.state} replace/>;
  if(location.pathname==='/login') return <Navigate to={landing} state={resume?.state} replace/>;
  if(location.pathname==='/' && !legacyRoute(location.hash)) return <Navigate to={landing} state={resume?.state} replace/>;
  const user=auth.user;
  if(!user)return null;
  const denied=<section role="alert">当前员工无系统管理权限。 <Link to="/workspace">返回工作总览</Link></section>;
  const employee=(title:string,content:React.ReactNode)=><EmployeeWorkspace key={scope} user={user} title={title}>{content}</EmployeeWorkspace>;
  return <Routes>
    <Route path="/workspace/review-result" element={employee('复查结果',<ReviewResultPage key={scope+location.search} actorId={user.employee_id}/> )}/>
    <Route path="/workspace/:section?" element={<EmployeeWorkspace key={scope} user={user}/>}/>
    <Route path="/brands/:brandId/applications/:applicationId" element={<LegacyBrandEntry/>}/>
    <Route path="/brands" element={<Navigate replace to="/workspace"/>}/>
    <Route path="/brands/:brandId" element={<LegacyBrandEntry/>}/>
    <Route path="/downloads" element={employee('Chrome 插件',<EmployeeClientDownload/>)}/>
    <Route path="/welcome" element={<Navigate replace to={landing}/>}/>
    <Route path="/p4/connect" element={releasedHandoff(location.hash)
      ?employee('本机复查',<PilotHandoffPage actorId={user.employee_id} key={scope+location.hash} handoff={releasedHandoff(location.hash)}/> )
      :<Navigate replace to="/workspace"/>}/>
    {operationReceiptsEnabled() && <Route path="/operations" element={employee('我的操作',<OperationReceiptsPage employeeId={user.employee_id}/>)}/>}
    <Route path="/assets" element={<Navigate to={user.is_superadmin?'/admin/assets':'/workspace'} replace/>}/>
    <Route path="/admin" element={<Navigate to="/admin/cockpit" replace/>}/>
    <Route path="/admin/cockpit/:section?" element={user.is_superadmin?<StationCockpit key={scope} user={user}/>:denied}/>
    <Route path="/admin/:section" element={user.is_superadmin?<AdminDetailWorkspace key={scope} user={user}/>:denied}/>
    <Route path="*" element={employee('页面不存在',<Link to="/workspace">返回工作总览</Link>)}/>
  </Routes>;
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

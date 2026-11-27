// Isolated UI experiment. Not a production entry or authentication integration test.
import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {AuthProvider} from '../../frontend/src/auth/AuthProvider.jsx';
import LoginPage from '../../frontend/src/auth/LoginPage.jsx';
import InternalShell from '../../frontend/src/layout/InternalShell.jsx';
import HomePage from '../../frontend/src/pages/HomePage.jsx';
import WorkbenchPage from '../../frontend/src/pages/WorkbenchPage.jsx';
import DownloadsPage from '../../frontend/src/pages/DownloadsPage.jsx';
import HeroPage from '../../frontend/src/pages/HeroPage.jsx';
import AssetsPage from '../../frontend/src/pages/AssetsPage.jsx';
import '../../frontend/src/brand-theme.css';
import '../../frontend/src/styles.css';
import '../../frontend/src/auth.css';
import '../../frontend/src/shell.css';
import '../../frontend/src/portal-experience.css';
import '../../frontend/src/workspace-ui.css';
import '../../frontend/src/dashboard/overview.css';
import {downloadCatalog} from '../../frontend/src/downloads/catalog.js';
function Lab(){
 const [page,setPage]=useState(new URLSearchParams(location.search).get('page') || 'hero');
 const [asset,setAsset]=useState('');
 return <><div style={{padding:'8px 16px',background:'#fff3c4',color:'#473d10',position:'fixed',bottom:0,right:0,zIndex:100,fontSize:12}}>合成交互实验 · 非真实登录/业务验收 <button onClick={()=>setPage('login')}>登录动效</button><button onClick={()=>setPage('hero')}>欢迎页</button></div>{page==='login'?<LoginPage/>:<InternalShell page={page} onNavigate={setPage} assetView={asset} onAssetSelect={setAsset} imageManagementUrl="" dataManagementUrl="">
 {page==='hero'?<HeroPage onEnter={()=>setPage('home')}/>:page==='home'?<HomePage dashboardEnabled/>:page==='workbench'?<WorkbenchPage brands={downloadCatalog.map(b=>({...b,applications:[]}))} loading={false} error="" onRetry={()=>{}}/>:page==='downloads'?<DownloadsPage/>:<AssetsPage selected={asset} services={{}} onRetry={()=>{}}/>}
 </InternalShell>}</>;
}
createRoot(document.getElementById('root')).render(<AuthProvider><Lab/></AuthProvider>);

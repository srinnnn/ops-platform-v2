import React from 'react';
import { Link, Navigate, useParams, useSearchParams } from 'react-router-dom';
import type { CoreEmployee } from '../api/core';
import DigitalWorkspaceShell, {DeskPageHeading} from '../layout/DigitalWorkspaceShell';
import AdminPage from './AdminPage';
import { adminAreas, adminDetailTitle, adminGroups, adminTools, areaPath, findAdminArea, type AdminArea } from './adminNavigation';

export default function AdminDetailWorkspace({user}: {user: CoreEmployee}) {
  const {section = ''} = useParams();
  const [params]=useSearchParams();
  if (!user.is_superadmin) {
    return <section role="alert">当前员工无系统管理权限。 <Link to="/workspace">返回工作总览</Link></section>;
  }
  const area=findAdminArea(section);
  if(area)return <Navigate replace to={areaPath(area,section,params)}/>;
  const title = adminDetailTitle(section);
  if (!title) return <Navigate replace to="/admin/cockpit"/>;
  return <DigitalWorkspaceShell kind="admin" user={user} current={title} groups={adminGroups()}
    toolsLabel="管理入口" extraLinks={adminTools()}>
    <AdminPage section={section}/>
  </DigitalWorkspaceShell>;
}

export function AdminAreaWorkspace({area,user}:{area:AdminArea;user:CoreEmployee}) {
  const [params]=useSearchParams();
  const {title,tabs}=adminAreas[area];
  const current=tabs.find(tab=>tab.id===params.get('tab'))??tabs[0];
  return <DigitalWorkspaceShell kind="admin" user={user} current={title} groups={adminGroups()}
    toolsLabel="管理入口" extraLinks={adminTools()}>
    <DeskPageHeading title={title} eyebrow=""/>
    <nav className="admin-area-tabs" aria-label={title+'功能'}>
      {tabs.map(tab=><Link key={tab.id} to={areaPath(area,tab.id,params)} aria-current={current.id===tab.id?'page':undefined}>{tab.label}</Link>)}
    </nav>
    <AdminPage key={current.id} section={current.id} showHeading={false}/>
  </DigitalWorkspaceShell>;
}

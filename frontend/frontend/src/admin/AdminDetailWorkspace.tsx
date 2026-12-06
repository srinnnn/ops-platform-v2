import React from 'react';
import { Link, Navigate, useParams, useSearchParams } from 'react-router-dom';
import type { CoreEmployee } from '../api/core';
import DigitalWorkspaceShell, {DeskPageHeading} from '../layout/DigitalWorkspaceShell';
import AdminPage from './AdminPage';
import { adminAreas, adminDetailTitle, adminGroups, adminTools, areaPath, findAdminArea, type AdminArea } from './adminNavigation';
import './admin-area-demo.css';

const areaHeading = {
  security: {eyebrow: 'SECURITY & AUDIT', subtitle: '管理员操作、员工行为、执行审计和异常事件的统一查询入口。', meta: '数据源：Core 审计'},
  employees: {eyebrow: 'EMPLOYEE & ACCESS MANAGEMENT', subtitle: '管理员工账号状态、角色，以及品牌和 P1–P4 模块授权。', meta: '权限变更写入 Core 审计'},
};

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
    <DeskPageHeading title={title} {...areaHeading[area]}/>
    <nav className="admin-area-tabs" aria-label={title+'功能'}>
      {tabs.map(tab=><Link key={tab.id} to={areaPath(area,tab.id,params)} aria-current={current.id===tab.id?'page':undefined}>{tab.label}</Link>)}
    </nav>
    <div className="area-demo"><AdminPage key={current.id} section={current.id} showHeading={false} initialEmployee={params.get('employee_id') || ''} areaPresentation/></div>
  </DigitalWorkspaceShell>;
}

import React, { useEffect, type ReactNode } from 'react';
import { Link, NavLink } from 'react-router-dom';
import type { CoreEmployee } from '../api/core';
import UiIcon from '../ui/UiIcon.jsx';
import UserMenu from './UserMenu.jsx';
import './digital-workspace.css';

export type DeskLink = { path: string; label: string; icon: string; badge?: string };
type LinkGroup = { label: string; links: readonly DeskLink[] };

export default function DigitalWorkspaceShell({ kind, user, current, groups, children, sidebar, actions, extraLinks, toolsLabel }: {
  kind: 'employee' | 'admin'; user: CoreEmployee; current: string; groups: LinkGroup[];
  children: ReactNode; sidebar?: ReactNode; actions?: ReactNode;
  extraLinks: { path: string; label: string }[]; toolsLabel: string;
}) {
  const admin = kind === 'admin';
  const workspace = admin ? '管理中心' : '员工数字工作站';
  const home = groups[0].links[0].path;
  useEffect(() => {
    const previous = document.title;
    document.title = current + ' · ' + workspace;
    return () => { document.title = previous; };
  }, [current, workspace]);
  return <div className={`digital-workspace digital-${kind}`}>
    <aside className="dw-sidebar">
      <Link to={home} className="dw-brandmark" aria-label={workspace}>
        <span className="dw-logo"><UiIcon name="package"/></span>
        <span><strong>{workspace}</strong><small>{admin ? 'SUPER ADMIN CONSOLE' : 'EMPLOYEE WORKSPACE'}</small></span>
      </Link>
      {sidebar}
      {groups.map(group => <div className="dw-nav-group" key={group.label}>
        <div className="dw-nav-label">{group.label}</div>
        <nav className="dw-nav" aria-label={group.label}>
          {group.links.map(link => <NavLink key={link.path} to={link.path} end aria-label={link.label} title={link.label}>
            <UiIcon name={link.icon}/><span className="dw-nav-copy">{link.label}</span>
            {link.badge && <span className="dw-nav-code">{link.badge}</span>}
          </NavLink>)}
        </nav>
      </div>)}
      <div className="dw-side-footer">
        <span className="dw-avatar" aria-hidden="true">{Array.from(user.name.trim())[0] || '员'}</span>
        <span className="dw-side-account"><strong>{user.name}</strong><small>{admin ? '全平台管理权限' : '个人工作空间'}</small></span>
        {admin && <span className="dw-admin-badge">ADMIN</span>}
      </div>
    </aside>
    <main className="dw-main">
      <header className="dw-topbar">
        <nav className="dw-crumb" aria-label="当前位置">
          {admin && <><Link to="/workspace">员工工作站</Link><span aria-hidden="true">/</span></>}
          <Link to={home}>{admin ? '管理中心' : '员工工作站'}</Link><span aria-hidden="true">/</span>
          <strong aria-current="page">{current}</strong>
        </nav>
        <div className="dw-top-actions">
          {actions}
          <details className="dw-entry-menu">
            <summary className="dw-button" aria-label={toolsLabel}><UiIcon name={admin ? 'settings' : 'help'}/><span>{toolsLabel}</span></summary>
            <div className="dw-entry-list">
              {extraLinks.map(link => <Link key={link.path} to={link.path}>{link.label}</Link>)}
            </div>
          </details>
          <UserMenu compact/>
        </div>
      </header>
      <div className="dw-content">{children}</div>
    </main>
  </div>;
}

export function DeskPageHeading({ id, title, eyebrow, subtitle, meta }: {
  id?: string; title: string; eyebrow: string; subtitle?: string; meta?: ReactNode;
}) {
  return <div className="dw-page-head">
    <div>
      <div className="dw-eyebrow">{eyebrow}</div>
      <h1 id={id}>{title}</h1>
      {subtitle && <div className="dw-subtitle">{subtitle}</div>}
    </div>
    {meta && <div className="dw-head-meta">{meta}</div>}
  </div>;
}

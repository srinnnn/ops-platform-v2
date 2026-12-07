import React, { useEffect, useRef, type ReactNode } from 'react';
import { Link, NavLink } from 'react-router-dom';
import type { CoreEmployee } from '../api/core';
import UiIcon from '../ui/UiIcon.jsx';
import UserMenu from './UserMenu.jsx';
import rscLogo from '../assets/baozun-rsc.png';
import './digital-workspace.css';

export type DeskLink = { path: string; label: string; icon: string; badge?: string };
type LinkGroup = { label: string; links: readonly DeskLink[] };

// Confirmed demo glyphs belong to this shell; application-specific icons stay unchanged.
const navigationGlyphs: Record<string, string> = {
  '工作总览': '⌂', 'P1 数据工作台': '▤', 'P2 素材工作台': '▧', 'P3 配置工作台': '⚙', 'P4 复查工作台': '✓',
  '我的工作流': '▧', '执行计划': '◷', '执行记录': '↺', '使用反馈': '✎',
  '综合驾驶舱': '▦', '效率分析': '◴', '品牌运营': '◇', '业务运行': '⌘', '系统监控': '⌁',
  '安全与审计': '⬡', '员工管理': '♙', '问题处理': '✎',
};

export default function DigitalWorkspaceShell({ kind, user, current, groups, children, sidebar, actions, extraLinks, toolsLabel }: {
  kind: 'employee' | 'admin'; user: CoreEmployee; current: string; groups: LinkGroup[];
  children: ReactNode; sidebar?: ReactNode; actions?: ReactNode;
  extraLinks: { path: string; label: string }[]; toolsLabel: string;
}) {
  const admin = kind === 'admin';
  const workspace = admin ? '管理中心' : '员工数字工作站';
  const home = groups[0].links[0].path;
  const toolsMenu=useRef<HTMLDetailsElement>(null);
  useEffect(()=>{
    const outside=(event:Event)=>{if(event.target instanceof Node&&!toolsMenu.current?.contains(event.target)&&toolsMenu.current)toolsMenu.current.open=false;};
    document.addEventListener('pointerdown',outside);document.addEventListener('focusin',outside);
    return()=>{document.removeEventListener('pointerdown',outside);document.removeEventListener('focusin',outside);};
  },[]);
  useEffect(()=>{if(toolsMenu.current)toolsMenu.current.open=false;},[current]);
  useEffect(() => {
    const previous = document.title;
    document.title = current + ' · ' + workspace;
    return () => { document.title = previous; };
  }, [current, workspace]);
  return <div className={`digital-workspace digital-${kind}`}>
    <aside className="dw-sidebar">
      <Link to={home} className="dw-brandmark" aria-label={workspace}>
        <img className="dw-logo" src={rscLogo} alt="" aria-hidden="true"/>
        <span><strong>{workspace}</strong><small>{admin ? 'SUPER ADMIN CONSOLE' : 'EMPLOYEE WORKSPACE'}</small></span>
      </Link>
      {sidebar}
      {groups.map(group => <div className="dw-nav-group" key={group.label}>
        <div className="dw-nav-label">{group.label}</div>
        <nav className="dw-nav" aria-label={group.label}>
          {group.links.map(link => <NavLink key={link.path} to={link.path} end aria-label={link.label} title={link.label}>
            {navigationGlyphs[link.label]
              ? <span className="dw-nav-icon" aria-hidden="true">{navigationGlyphs[link.label]}</span>
              : <UiIcon name={link.icon}/>}
            <span className="dw-nav-copy">{link.label}</span>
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
          {admin && <><Link to="/workspace">运营中台</Link><span aria-hidden="true">/</span></>}
          <Link to={home}>{admin ? '管理中心' : '员工工作站'}</Link><span aria-hidden="true">/</span>
          <strong aria-current="page">{current}</strong>
        </nav>
        <div className="dw-top-actions">
          {actions}
          <details className="dw-entry-menu" ref={toolsMenu} onKeyDown={event=>{if(event.key==='Escape'&&toolsMenu.current?.open){event.preventDefault();event.stopPropagation();toolsMenu.current.open=false;toolsMenu.current.querySelector('summary')?.focus();}}}>
            <summary className="dw-button" aria-label={toolsLabel}><span>{toolsLabel}</span></summary>
            <nav className="dw-entry-list" aria-label={toolsLabel+'入口'}>
              {extraLinks.map(link => <Link key={link.path} to={link.path} onClick={()=>{if(toolsMenu.current)toolsMenu.current.open=false;}}>{link.label}</Link>)}
            </nav>
          </details>
          {!admin && user.is_superadmin && <Link className="dw-button" to="/admin/cockpit" aria-label="管理中心">管理中心</Link>}
          <UserMenu compact/>
          {admin && <Link to="/workspace" className="dw-button">返回员工工作站</Link>}
        </div>
      </header>
      <div className="dw-content">{children}</div>
    </main>
  </div>;
}

export function DeskPageHeading({ id, title, eyebrow, subtitle, meta }: {
  id?: string; title: string; eyebrow: string; subtitle?: ReactNode; meta?: ReactNode;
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

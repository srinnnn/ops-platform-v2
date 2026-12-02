import React from 'react';
import WorkspaceStars from './WorkspaceStars.jsx';
import baozunLogo from '../assets/baozun-rsc.png';
import UserMenu from './UserMenu.jsx';
import DigitalClock from './DigitalClock.jsx';
import './space.css';

const navigation = [
  { page: 'workspace', label: '员工数字工作站' },
  { page: 'workbench', label: '品牌工作台' },
  { page: 'downloads', label: '品牌工具集' },
];

export default function InternalShell({ page, onNavigate, children, isAdmin = false, receiptsEnabled = false }) {
  const welcome = page === 'hero';
  const items = [
    ...navigation,
    ...(receiptsEnabled ? [{ page: 'operations', label: '我的操作' }] : []),
    ...(isAdmin ? [{ page: 'admin', label: '管理中台' }] : []),
  ];
  return <div className="space-shell" data-area={page} data-surface={welcome ? 'welcome' : page === 'admin' ? 'admin' : ['workspace','workbench','downloads','operations'].includes(page) ? 'daylight' : 'workspace'}>
    {!['workspace', 'downloads', 'admin'].includes(page) && <WorkspaceStars active={!welcome && page !== 'workbench'} />}
    <header className="space-header">
      <button className="space-brand" type="button" aria-label="宝尊RSC一组，返回首页" onClick={() => onNavigate('hero')}>
        <img src={baozunLogo} alt="" /><span>宝尊RSC一组</span>
      </button>
      {(!welcome || isAdmin || receiptsEnabled) && <nav aria-label="中台导航">{items.filter(item => !welcome || ['admin','operations'].includes(item.page)).map(item =>
        <button type="button" key={item.page} aria-current={page === item.page ? 'page' : undefined} onClick={() => onNavigate(item.page)}>{item.label}</button>
      )}</nav>}
      <div className="space-header-tools"><DigitalClock /><UserMenu /></div>
    </header>
    <main className="space-main"><div key={page} className="portal-page-transition" data-page={page}>{children}</div></main>
  </div>;
}

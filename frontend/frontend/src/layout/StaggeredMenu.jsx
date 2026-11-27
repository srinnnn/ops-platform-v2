// Adapted from React Bits StaggeredMenu (JS + CSS) for the portal's controlled navigation.
import React, { useLayoutEffect, useRef } from 'react';
import { gsap } from 'gsap';
import baozunLogo from '../assets/baozun-rsc.png';
import './StaggeredMenu.css';

export default function StaggeredMenu({ open, page, items, assetView, onToggle, onNavigate, onAssetSelect, imageManagementUrl, dataManagementUrl }) {
  const panelRef = useRef(null);
  const layersRef = useRef(null);
  const firstRenderRef = useRef(true);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    const layers = Array.from(layersRef.current?.children || []);
    const labels = Array.from(panel?.querySelectorAll('.sm-item-label') || []);
    if (!panel) return;
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    gsap.killTweensOf([panel, ...layers, ...labels]);

    if (firstRenderRef.current || reducedMotion) {
      gsap.set([panel, ...layers], { xPercent: open ? 0 : -105 });
      gsap.set(labels, { yPercent: open ? 0 : 105, opacity: open ? 1 : 0 });
      firstRenderRef.current = false;
      return;
    }

    if (open) {
      gsap.set(labels, { yPercent: 105, opacity: 0 });
      const timeline = gsap.timeline();
      layers.forEach((layer, index) => timeline.to(layer, { xPercent: 0, duration: 0.48, ease: 'power4.out' }, index * 0.07));
      timeline.to(panel, { xPercent: 0, duration: 0.6, ease: 'power4.out' }, 0.16);
      timeline.to(labels, { yPercent: 0, opacity: 1, duration: 0.68, stagger: 0.075, ease: 'power4.out' }, 0.34);
      return () => timeline.kill();
    }

    const closing = gsap.timeline();
    closing.to(labels, { opacity: 0, yPercent: 35, duration: 0.16, stagger: 0.025 }, 0);
    closing.to([panel, ...layers], { xPercent: -105, duration: 0.42, stagger: 0.04, ease: 'power3.out' }, 0);
    return () => closing.kill();
  }, [open]);

  React.useEffect(() => {
    if (!open) return;
    const onKeyDown = event => { if (event.key === 'Escape') onToggle(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onToggle]);

  return <>
    <div className={`staggered-menu-wrapper${open ? ' is-open' : ''}`}>
      <div className="sm-prelayers" ref={layersRef} aria-hidden="true"><div className="sm-prelayer sm-prelayer-first" /><div className="sm-prelayer sm-prelayer-second" /></div>
      <aside id="staggered-menu-panel" className="staggered-menu-panel" ref={panelRef} aria-label="中台导航" aria-hidden={!open} inert={!open ? true : undefined}>
        <div className="sm-panel-inner">
          <span className="sm-menu-caption">工作区域 / NAVIGATION</span>
          <nav aria-label="中台导航"><ol className="sm-panel-list">
            {items.map((item, index) => <li className="sm-panel-item-wrap" key={item.page}>
              <button type="button" className={`sm-panel-item${page === item.page ? ' is-active' : ''}`} aria-label={item.label} aria-current={page === item.page ? 'page' : undefined} onClick={() => onNavigate(item.page)}>
                <span className="sm-item-index">{item.page === 'hero' ? '↖' : String(index).padStart(2, '0')}</span><span className="sm-item-clip"><span className="sm-item-label">{item.label}</span></span><span className="sm-item-arrow" aria-hidden="true">↗</span>
              </button>
            </li>)}</ol></nav>
          {page === 'assets' && <div className="sm-subnav" aria-label="数据与图片二级选项">
            <span className="sm-subnav-caption">服务入口 / SERVICES</span>
            {dataManagementUrl ? <a href={dataManagementUrl} target="_blank" rel="noopener noreferrer" onClick={() => onAssetSelect('data')}>数据管理 ↗</a> : <button type="button" disabled>数据管理</button>}
            {imageManagementUrl ? <a href={imageManagementUrl} target="_blank" rel="noopener noreferrer" onClick={() => onAssetSelect('images')}>图片管理 ↗</a> : <button type="button" disabled>图片管理</button>}
          </div>}
          <div className="sm-panel-footer"><span className="status-dot" /> 运营一组工作空间</div>
        </div>
      </aside>
      <div className="staggered-menu-header">
        <div className="sm-logo"><img className="sm-brand-logo" src={baozunLogo} alt="BAOZUN RSC" /><strong>RSC运营一组</strong></div>
        <button className="sm-toggle" type="button" aria-label={open ? '关闭导航' : '打开导航'} title={open ? '收起导航并返回欢迎页' : '展开导航并进入运营首页'} aria-expanded={open} aria-controls="staggered-menu-panel" onClick={onToggle}>
          <span className="sm-toggle-label">{open ? '返回' : '菜单'}</span><span className={`sm-icon${open ? ' is-open' : ''}`} aria-hidden="true"><span /><span /></span>
        </button>
      </div>
    </div>
  </>;
}

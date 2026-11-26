import React, { useId, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import BrandLogo from '../ui/BrandLogo.jsx';
import SpotlightSurface from '../ui/SpotlightSurface.jsx';
import WorkspaceHeading from '../ui/WorkspaceHeading.jsx';
import UiIcon from '../ui/UiIcon.jsx';
import HorizontalCarousel from '../ui/HorizontalCarousel.jsx';

function ProjectCards({ brand }) {
  return brand.applications.length ? <div className="portal-project-list">{brand.applications.map(app =>
    <SpotlightSurface as="a" className="portal-project-card" key={`${brand.code}:${app.id}`} href={app.url} target="_blank" rel="noopener noreferrer" aria-label={`${app.name}，新标签页打开`}>
      <div className="project-card-top"><div className="portal-project-logo"><BrandLogo code={brand.code} label={`${brand.name} Logo`} /></div><span className="project-service-type"><UiIcon name={app.service_type === 'dam' ? 'image' : 'chart'} />{app.service_type === 'dam' ? '素材服务' : app.service_type === 'weekly' ? '周报服务' : app.service_type === 'biore' ? '日报服务' : '品牌服务'}</span></div>
      <div className="project-card-copy"><b>{app.name.replace(/\s*工作台$/, '')}</b><p>{app.description}</p></div>
      <div className="project-card-footer"><small><i />中台统一登录</small><span>打开工作区 <UiIcon name="arrow" /></span></div>
    </SpotlightSurface>)}
  </div> : <p className="portal-brand-placeholder">该品牌项目正在建设中，敬请期待</p>;
}

export function BrandProjects({ brands, selected, onSelect, showCards = true }) {
  const brand = brands.find(item => item.code === selected);
  const selectionId = useId();
  const reduceMotion = useReducedMotion();
  return <>
    <HorizontalCarousel label="选择品牌" viewportClassName="brand-switcher">{brands.map(item => <button className={`brand-choice${selected === item.code ? ' is-selected' : ''}`} type="button" aria-label={`选择品牌：${item.name}`} aria-pressed={selected === item.code} key={item.code} onClick={() => onSelect(item.code)}>
      {selected === item.code && <motion.span className="brand-choice-active" layoutId={reduceMotion ? undefined : selectionId} transition={{ type: 'spring', bounce: .12, duration: reduceMotion ? 0 : .35 }} />}
      <span className="brand-choice-logo" aria-hidden="true"><BrandLogo code={item.code} /></span><strong>{item.name}</strong><small>{item.applications === undefined ? '选择查看' : item.applications.length ? `${item.applications.length} 个项目入口` : '暂无可用项目入口'}</small>
      <span className="brand-choice-check" aria-hidden="true"><UiIcon name="check" /></span>
    </button>)}</HorizontalCarousel>
    {showCards && brand && <ProjectCards brand={brand} />}
  </>;
}

export default function WorkbenchPage({ brands, loading, error, onRetry }) {
  const [selected, setSelected] = useState('');
  const activeBrand = brands.find(item => item.code === selected);
  return <section className="workbench-page">
    <WorkspaceHeading className="workbench-heading" eyebrow="BRAND SERVICES" title="品牌服务" description="选择品牌，让业务有序展开。" aside={<span className="workspace-counter"><UiIcon name="brands" />{loading || error ? '品牌目录' : `${brands.length} 个品牌`}</span>} />
    <div className="workbench-picker"><div className="workbench-picker-heading"><div><h3>选择品牌</h3><p>所有业务项目，按品牌集中呈现</p></div></div>
      {error ? <div className="portal-load-error" role="alert"><p>{error}</p><button onClick={onRetry}>重新加载入口</button></div> : loading ? <p role="status">正在加载品牌入口…</p> : <BrandProjects brands={brands} selected={selected} onSelect={setSelected} showCards={false} />}
    </div>
    <div className="workbench-projects-heading"><div><h3>项目入口</h3><p>{activeBrand ? `${activeBrand.name} · ${activeBrand.applications.length} 个已接入项目` : '先选择一个品牌以查看可用服务'}</p></div></div>
    {activeBrand && <ProjectCards brand={activeBrand} />}
    {!activeBrand && !loading && !error && <div className="workbench-empty"><span><UiIcon name="brands" /></span><strong>从上方选择一个品牌</strong><p>对应的周报、图片及商品服务会显示在这里。</p></div>}
  </section>;
}

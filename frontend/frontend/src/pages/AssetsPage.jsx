import React from 'react';
import SpotlightSurface from '../ui/SpotlightSurface.jsx';
import WorkspaceHeading from '../ui/WorkspaceHeading.jsx';
import ServicePreview from '../ui/ServicePreview.jsx';
import UiIcon from '../ui/UiIcon.jsx';

const modules = {
  data: { number: '01', name: '数据管理', english: 'DATA MANAGEMENT', urlKey: 'data_management_url', description: '进入品牌向量库，查看各品牌库状态、图片记录与更新时间。' },
  images: { number: '02', name: '图片管理', english: 'IMAGE MANAGEMENT', urlKey: 'image_management_url', description: '进入 DAM 图片管理服务，管理品牌图片素材。' },
};

export default function AssetsPage({ selected, services = {}, onRetry }) {
  return <section className="assets-page">
    <WorkspaceHeading className="assets-heading" eyebrow="DATA & VISUAL ASSETS" title="数据 / 图片" description="让业务数据与品牌素材，各归其位。" />
    {services.error && <div className="portal-load-error" role="alert"><p>{services.error}</p><button onClick={onRetry}>重新加载入口</button></div>}
    <div className="assets-module-grid">
      {Object.entries(modules).map(([key, module]) => <SpotlightSurface as="article" className={`assets-module${selected === key ? ' is-selected' : ''}`} key={key}>
        <div className="assets-module-top"><span>{module.english}</span><span className="assets-module-status">{services[module.urlKey] ? '已接入' : services.loading ? '加载中' : '暂不可用'}</span></div>
        <ServicePreview type={key} />
        <div className="assets-module-copy"><span className="assets-service-icon"><UiIcon name={key === 'data' ? 'data' : 'image'} /></span><h3>{module.name}</h3><p>{module.description}</p></div>
        <div className="assets-module-footer">{services[module.urlKey] ? <a className="assets-service-link" href={services[module.urlKey]} target="_blank" rel="noopener noreferrer">进入{module.name} ↗</a> : <span>{services.loading ? '正在加载入口…' : '入口暂不可用'}</span>}</div>
      </SpotlightSurface>)}
    </div>
    <p className="assets-note">服务将在新标签页打开，沿用中台统一登录。</p>
  </section>;
}

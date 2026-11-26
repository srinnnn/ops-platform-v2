import React from 'react';
import { categoryColors, format, statusColors } from './Charts.jsx';
import ProgressBar from '../ui/ProgressBar.jsx';

export default function DevelopmentProgress({ rows }) {
  if (!rows.length) return <p className="analytics-empty">当前范围暂无已排期事项</p>;
  return <div className="development-cards">{rows.map(item => {
    const progress = item.progress;
    const color = progress == null ? '#a8b8c6' : item.status === '已完成' ? '#3bb67d' : categoryColors[item.category];
    return <article className="development-card" key={item.id} aria-label={`${item.name}开发进展`}>
      <div className="development-card-heading"><span className="category-pill">{item.category}</span><span className="development-state" style={{ '--state-color': statusColors[item.status] }}><i />{item.status}</span></div>
      <div className="development-title"><h4>{item.name}</h4><strong>{progress == null ? '待填' : <>{format(progress * 100)}<small>%</small></>}</strong></div>
      <ProgressBar value={progress == null ? null : progress * 100} color={color} label={`${item.name}：${progress == null ? '进度待填' : `${format(progress * 100)}%`}`} />
      <div className="development-meta"><span>已开发品牌 <b>{item.developed_brands == null ? '待填' : `${format(item.developed_brands, 0)} 个`}</b></span><span><time>{item.start_date || '开始待定'}</time><i aria-hidden="true">→</i><time>{item.end_date || '结束待定'}</time></span></div>
    </article>;
  })}</div>;
}

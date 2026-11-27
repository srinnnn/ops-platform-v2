import React, { useState } from 'react';
import UiIcon from '../ui/UiIcon.jsx';

export const categories = ['P1', 'P2', 'P3', 'P4', '定制化需求'];
export const categoryColors = { P1: '#014b7d', P2: '#3795d1', P3: '#59dc9d', P4: '#199ba2', '定制化需求': '#a8b8c6' };
export const statusColors = { '进行中': '#3795d1', '已完成': '#3bb67d', '未开始（12底完成）': '#85c4e7', '暂不开发': '#7b8c9b', '内容中心适配': '#71c9b0', '集团开发内容': '#014b7d', '待开发（12月底不确认）': '#b5dae8', '未填写': '#dce4eb' };
export const format = (value, decimals = 1) => value == null ? '—' : Number(value).toLocaleString('zh-CN', { maximumFractionDigits: decimals });
export const dateTime = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '尚未更新';

export function Panel({ title, detail, children, className = '', action }) {
  return <section className={`analytics-panel ${className}`} aria-label={title}>
    <div className="analytics-panel-heading"><div className="panel-title-group"><span className="panel-icon"><UiIcon name={title === '开发进展' ? 'calendar' : 'chart'} /></span><div><h3>{title}</h3>{detail && <p>{detail}</p>}</div></div>{action}</div>{children}
  </section>;
}

export function CategoryLegend() {
  return <div className="chart-legend">{categories.slice(0, 4).map(category => <span key={category}><i style={{ background: categoryColors[category] }} />{category}</span>)}</div>;
}

export function BrandDistribution({ rows }) {
  const [active, setActive] = useState(null);
  const max = Math.max(1, ...rows.map(row => row.hours));
  const selectedRow = rows.find(row => row.id === active?.id);
  const selectedValue = selectedRow?.categories[active?.category];
  if (!rows.length) return <p className="analytics-empty">暂无品牌数据</p>;
  return <div className="brand-column-chart">
    <CategoryLegend />
    <div className="brand-column-tooltip" role="status">{selectedRow && selectedValue > 0 ? `${selectedRow.name} · ${active.category}：${format(selectedValue)} 小时` : '柱高表示月耗时，色段表示 P1–P4 工作结构'}</div>
    <div className="brand-column-frame">
      <div className="brand-value-axis" aria-hidden="true">{[1, .75, .5, .25, 0].map(ratio => <span key={ratio}>{format(max * ratio)}</span>)}</div>
      <div className="brand-column-scroll" tabIndex={0} role="group" aria-label="各品牌耗时垂直堆叠柱状图">
        <div className="brand-column-grid" style={{ gridTemplateColumns: `repeat(${rows.length}, minmax(0, 1fr))`, width: `${rows.length * 80}px` }}>
          {rows.map(row => <div className="brand-column" key={row.id}>
            <div className="brand-column-space"><div className="brand-column-fill" style={{ height: `${row.hours / max * 100}%` }}>
              <b className="brand-column-total">{format(row.hours)}</b>
              {categories.filter(category => row.categories[category] > 0).map(category => <button type="button" className="brand-column-segment" key={category}
                style={{ height: `${row.categories[category] / row.hours * 100}%`, background: categoryColors[category] }}
                aria-label={`${row.name} ${category}：${format(row.categories[category])} 小时`} title={`${row.name} · ${category}：${format(row.categories[category])} 小时`}
                onPointerEnter={() => setActive({ id: row.id, category })} onPointerLeave={() => setActive(null)}
                onFocus={event => { event.currentTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); setActive({ id: row.id, category }); }} onBlur={() => setActive(null)}
                onClick={() => setActive({ id: row.id, category })} />)}
            </div></div>
            <span className="brand-column-name" title={row.name}>{row.name}</span>
          </div>)}
        </div>
      </div>
    </div>
    <div className="brand-column-footnote"><span>月耗时 · 小时</span><span>左右滚动查看全部 {rows.length} 个品牌 →</span></div>
  </div>;
}

export function CategoryColumns({ rows, metric = 'hours' }) {
  const shown = rows.filter(row => row.name !== '定制化需求' || row[metric] != null && row[metric] > 0);
  const max = Math.max(1, ...shown.map(row => row[metric] ?? 0));
  return <div className="category-columns">{shown.map(row => <div className="category-column" key={row.name}>
    <div className="column-space"><div className="column-fill" style={{ height: `${(row[metric] ?? 0) / max * 100}%`, background: categoryColors[row.name] }}><b>{format(row[metric], metric === 'hc' ? 2 : 1)}</b></div></div>
    <strong>{row.name}</strong>
  </div>)}</div>;
}

export function StatusDistribution({ rows }) {
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  const done = rows.find(row => row.name === '已完成')?.count || 0;
  let from = 0;
  const segments = rows.map(row => {
    const to = from + row.count / (total || 1) * 100;
    const segment = `${statusColors[row.name]} ${from}% ${to}%`;
    from = to;
    return segment;
  });
  return <div className="status-chart">
    <div className="status-donut" role="img" aria-label={`已完成占比 ${format(done / (total || 1) * 100)}%`} style={{ background: total ? `conic-gradient(${segments.join(',')})` : '#e7edf2' }}><div><b>{format(done / (total || 1) * 100)}<small>%</small></b><span>已完成占比</span></div></div>
    <ul className="status-legend">{rows.map(row => <li key={row.name}><i style={{ background: statusColors[row.name] }} /><span>{row.name}</span><b>{row.count}</b><small>{format(row.count / (total || 1) * 100)}%</small></li>)}</ul>
  </div>;
}

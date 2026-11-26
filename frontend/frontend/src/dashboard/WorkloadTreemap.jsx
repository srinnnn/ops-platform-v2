import React, { useId, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'motion/react';
import { categories, categoryColors, format } from './Charts.jsx';
import { compactTreemap } from './geometry.js';
import useElementSize from './useElementSize.js';

const share = value => value > 0 && value < .01 ? '<0.01' : format(value, value < .1 ? 2 : 1);

function OtherDetails({ node, id, onClose, reduceMotion }) {
  const present = useIsPresent();
  return <motion.div className="treemap-other-reveal" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ height: { duration: reduceMotion ? 0 : .34, ease: [.22, 1, .36, 1] }, opacity: { duration: reduceMotion ? 0 : .2 } }} aria-hidden={!present || undefined} inert={!present ? true : undefined}>
    <section className="treemap-other-details" id={id} aria-label="其他工作项明细">
      <header><div><span className="treemap-detail-label">合并工作项</span><h4>其他 {node.items.length} 项明细</h4></div><div className="treemap-other-actions"><strong>合计 {format(node.hours)} <small>小时 / 月</small></strong><button type="button" onClick={onClose}>收起明细 <span aria-hidden="true">↑</span></button></div></header>
      <table role="table"><thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">分类</th><th role="columnheader" scope="col">工作项名称</th><th role="columnheader" scope="col">月耗时（小时）</th></tr></thead>
        <tbody role="rowgroup">{node.items.map(item => <tr role="row" key={item.id}><td role="cell"><span className="category-pill">{item.category}</span></td><th role="rowheader" scope="row">{item.name}</th><td role="cell">{format(item.hours)}</td></tr>)}</tbody>
      </table>
    </section>
  </motion.div>;
}

export default function WorkloadTreemap({ rows }) {
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [otherOpen, setOtherOpen] = useState(false);
  const otherTrigger = useRef(null);
  const reduceMotion = useReducedMotion();
  const [ref, size] = useElementSize();
  const detailId = useId();
  const filtered = useMemo(() => rows.filter(row => row.hours > 0 && row.name.toLowerCase().includes(search.trim().toLowerCase())), [rows, search]);
  const nodes = useMemo(() => compactTreemap(filtered, size.width, size.height), [filtered, size]);
  const total = filtered.reduce((sum, row) => sum + row.hours, 0);
  const selected = nodes.find(row => row.id === selectedId) || nodes.find(row => !row.isOther) || nodes[0];
  const showOtherDetails = Boolean(selected?.isOther && otherOpen);
  const available = categories.filter(category => filtered.some(row => row.category === category));

  return <div className="workload-treemap">
    <div className="treemap-toolbar">
      <input className="chart-search" aria-label="搜索工作项图表" placeholder="搜索工作项名称" value={search} onChange={event => { setSearch(event.target.value); setSelectedId(null); setOtherOpen(false); }} />
      <p role="status">{search.trim() ? '匹配' : '全部'} <b>{filtered.length}</b> 项<span>合计 <b>{format(total)}</b> 小时 / 月</span></p>
    </div>
    <div className="treemap-key"><div className="chart-legend">{available.map(category => <span key={category}><i style={{ background: categoryColors[category] }} />{category}</span>)}</div><span>点击色块查看详情 · 面积代表月耗时</span></div>
    <div className={`treemap-explorer${selected ? '' : ' is-empty'}`}>
      <div ref={ref} className="treemap-canvas" role="group" aria-label="工作项月耗时矩形树图">
        {nodes.map(node => {
          const showName = node.width >= 52 && node.height >= 43;
          const showHours = showName && node.width >= 75 && node.height >= 95;
          const large = node.width >= 150 && node.height >= 155;
          return <button type="button" key={node.id} ref={node.isOther ? otherTrigger : undefined} className={`treemap-cell${node.isOther ? ' is-other' : ''}${selected?.id === node.id ? ' is-selected' : ''}${large ? ' is-large' : ''}`}
            style={{ left: `${node.x / size.width * 100}%`, top: `${node.y / size.height * 100}%`, width: `${node.width / size.width * 100}%`, height: `${node.height / size.height * 100}%`, '--cell-color': node.isOther ? '#014b7d' : categoryColors[node.category] || '#a8b8c6', '--cell-padding': showName ? `${Math.min(large ? 16 : 10, node.width / 10, node.height / 10)}px` : '0px', '--cell-gutter': `${Math.min(3, node.width / 8, node.height / 8)}px` }}
            aria-label={`${node.isOther ? `其他 ${node.items.length} 项` : `${node.name}，${node.category}`}，${format(node.hours)} 小时，占 ${share(node.hours / total * 100)}%`}
            aria-pressed={selected?.id === node.id} aria-describedby={detailId}
            aria-expanded={node.isOther ? showOtherDetails : undefined} aria-controls={node.isOther && showOtherDetails ? `${detailId}-other` : undefined}
            title={`${node.name} · ${node.category} · ${format(node.hours)} 小时 · ${share(node.hours / total * 100)}%`}
            onFocus={() => { setSelectedId(node.id); if (!node.isOther) setOtherOpen(false); }} onClick={() => { setSelectedId(node.id); setOtherOpen(node.isOther ? !showOtherDetails : false); }}>
            <span className="treemap-cell-inner">{large && <span className="treemap-cell-category">{node.isOther ? '合并明细' : node.category}</span>}{node.isOther ? <><strong>其他 · {node.items.length} 项</strong>{showHours && <span><b>{format(node.hours)}</b><small> h / 月</small></span>}{large && <em>合并耗时 · {share(node.hours / total * 100)}%</em>}</> : <>{showName && <strong>{node.name}</strong>}{showHours && <span><b>{format(node.hours)}</b><small> h / 月</small></span>}{large && <em>占总耗时 {share(node.hours / total * 100)}%</em>}</>}</span>
          </button>;
        })}
        {!nodes.length && <p className="treemap-empty">{search.trim() ? '没有匹配的工作项，试试其他名称' : '当前筛选下暂无耗时记录'}</p>}
      </div>
      {selected && <aside id={detailId} className="treemap-detail"><div className="treemap-detail-heading"><span className="treemap-detail-label">{selected.isOther ? '小项合并' : '当前工作项'}</span><strong>{selected.isOther ? `其他 ${selected.items.length} 项` : selected.name}</strong></div><dl><div><dt>{selected.isOther ? '范围' : '分类'}</dt><dd><span className="category-pill">{selected.isOther ? '合并明细' : selected.category}</span></dd></div><div><dt>月耗时</dt><dd>{format(selected.hours)}<small> 小时</small></dd></div><div><dt>图中占比</dt><dd>{share(selected.hours / total * 100)}<small>%</small></dd></div></dl>
        <p className="treemap-detail-hint">{selected.isOther ? showOtherDetails ? '完整明细已在下方展开，再次点击“其他”可收起。' : '点击“其他”色块展开完整明细，查看每项名称、分类与月耗时。' : '选择其他色块，查看对应投入。小项按真实合计汇入“其他”。'}</p>
      </aside>}
    </div>
    <AnimatePresence initial={false}>{showOtherDetails && <OtherDetails key={selected.id} node={selected} id={`${detailId}-other`} reduceMotion={reduceMotion} onClose={() => { setOtherOpen(false); otherTrigger.current?.focus({ preventScroll: true }); }} />}</AnimatePresence>
  </div>;
}

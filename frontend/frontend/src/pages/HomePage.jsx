import React, { useState } from 'react';
import LayoutTextFlip from './LayoutTextFlip.jsx';
import useDashboard from '../dashboard/useDashboard.js';
import { BrandDistribution, CategoryColumns, Panel, StatusDistribution, categories, dateTime, format } from '../dashboard/Charts.jsx';
import WorkloadTreemap from '../dashboard/WorkloadTreemap.jsx';
import DevelopmentProgress from '../dashboard/DevelopmentProgress.jsx';
import useDashboardUpload from '../dashboard/useDashboardUpload.js';
import StatefulButton from '../ui/StatefulButton.jsx';
import WorkspaceHeading from '../ui/WorkspaceHeading.jsx';
import MetricCard from '../ui/MetricCard.jsx';
import UiIcon from '../ui/UiIcon.jsx';
import '../dashboard/dashboard.css';
import '../dashboard/dashboard-visuals.css';

const heroWords = ['进展可见', '覆盖可查', '协同有序'];

export default function HomePage({ dashboardEnabled = false }) {
  const [brand, setBrand] = useState('');
  const [category, setCategory] = useState('');
  const { data, loading, error, reload } = useDashboard(`?${new URLSearchParams({ brand_id: brand, category })}`, dashboardEnabled);
  const document = data?.document;
  const summary = data?.summary;
  const ready = !!document?.work_items.length;
  const development = summary?.work_items.filter(item => item.start_date || item.end_date) || [];
  const upload = useDashboardUpload(data, () => { setBrand(''); setCategory(''); reload(); });

  return <section className="dashboard-page analytics-page">
    {!dashboardEnabled && <div className="download-contract-note" role="status">运营看板交互已保留。工时、HC、开发进展及 Excel 导入待独立数据契约接入，当前不展示演示指标。</div>}
    <WorkspaceHeading className="dashboard-hero analytics-hero" eyebrow="OPERATIONS OVERVIEW" ariaLabel="品牌运营，进展可见" title={<LayoutTextFlip text="品牌运营，" words={heroWords} />} description="从品牌投入到开发进展，清晰掌握每一项运营工作。" aside={<div className="analytics-hero-meta"><span className="workspace-period"><UiIcon name="calendar" />{document?.period_label || '月度耗时基线'}</span><small>更新于 {dateTime(data?.updated_at)}</small></div>} />
    <section className="analytics-overview-board" aria-labelledby="business-overview-title">
      <div className="analytics-toolbar"><div className="overview-title"><span className="overview-title-icon"><UiIcon name="chart" /></span><div><span className="section-kicker">BUSINESS OVERVIEW</span><h3 id="business-overview-title">运营数据概览</h3></div></div>
        <div className="analytics-filters"><label>品牌<select value={brand} onChange={e => setBrand(e.target.value)} disabled={!ready || loading}><option value="">全部品牌</option>{document?.brands.filter(b => !b.archived).map(b => <option value={b.id} key={b.id}>{b.name}</option>)}</select></label>
          <label>分类<select value={category} onChange={e => setCategory(e.target.value)} disabled={!ready || loading}><option value="">全部分类</option>{categories.map(c => <option key={c}>{c}</option>)}</select></label>
          {(brand || category) && <button onClick={() => { setBrand(''); setCategory(''); }}>清除筛选</button>}<button onClick={reload} disabled={loading}>刷新</button>
          {data?.can_edit && <input ref={upload.inputRef} type="file" accept=".xlsx" aria-label="上传 P1–P4 工作簿" hidden onChange={upload.upload} />}
          <StatefulButton className="analytics-manage-link" disabled={loading || !data?.can_edit} busy={upload.busy} loadingLabel="更新中…" icon={<UiIcon name="upload" />} title={data?.can_edit ? '上传新的完整 P1–P4 工作簿，校验后更新看板' : '当前账号仅可查看，请由看板维护人更新'} aria-describedby={data && !data.can_edit ? 'dashboard-upload-permission' : undefined} onClick={() => upload.inputRef.current?.click()}>更新 P1–P4 数据</StatefulButton>
        </div>
      </div>
      {data && !data.can_edit && <p className="dashboard-permission-note" id="dashboard-upload-permission">当前账号仅可查看。更新 P1–P4 数据需由看板维护人操作。</p>}
      {upload.notice && <p className={`dashboard-upload-notice${upload.notice.error ? ' is-error' : ''}`} role={upload.notice.error ? 'alert' : 'status'}>{upload.notice.text}</p>}
      {error && <div className="portal-load-error" role="alert"><p>{error}</p><button onClick={reload}>重新加载看板</button></div>}
      {loading && <p className="analytics-loading" role="status">正在更新看板数据…</p>}
      {!loading && !error && !ready && <div className="analytics-welcome"><span className="section-kicker">DASHBOARD DATA</span><h3>导入明细，点亮运营看板</h3><p>{data?.can_edit ? '点击上方“更新 P1–P4 数据”，上传工作簿即可生成图表。' : '请由看板维护人上传 P1–P4 工作簿。'}</p></div>}
      {ready && summary && <div aria-busy={loading} className={loading ? 'analytics-refreshing' : ''}>
        <div className="analytics-kpis">
          <MetricCard label="品牌总数" value={format(summary.brand_count, 0)} unit="个" description="当前范围内的运营品牌" icon="brands" />
          <MetricCard label="已排期项数" value={format(summary.scheduled_count, 0)} unit="项" description="已填写开始或结束日期" icon="calendar" />
          <MetricCard label="月度总耗时" value={format(summary.monthly_hours)} unit="小时" description="由品牌耗时明细汇总" icon="clock" featured />
          <MetricCard label="已完成事项" value={format(summary.completed_count, 0)} unit="项" description={`另有 ${summary.in_progress_count} 项正在推进`} icon="check" />
        </div>
        <div className="analytics-two-grid analytics-business-row">
          <Panel title="各品牌 P1–P4 耗时分布" detail="对比品牌投入规模与工作结构" action={<span className="overview-count">{summary.brands.length} 个品牌</span>}><BrandDistribution rows={summary.brands} /></Panel>
          <Panel title="开发进展" detail="已排期工作项的完成进度与日期" className="analytics-development" action={<span className="overview-count">{development.length} 项</span>}><DevelopmentProgress rows={development} /></Panel>
        </div>
      </div>}
    </section>
    {ready && summary && <div aria-busy={loading} className={loading ? 'analytics-refreshing' : ''}>
      <div className="analytics-section-label"><span className="section-kicker">02 / PROGRESS & WORKLOAD</span><h3>进度与投入结构</h3></div>
      <div className="analytics-three-grid">
        <Panel title="状态分布" detail="按工作项状态统计"><StatusDistribution rows={summary.statuses} /></Panel>
        <Panel title="分类月耗时" detail="月耗时（小时）"><CategoryColumns rows={summary.categories} /></Panel>
        <Panel title="分类 HC 分布" detail="工作项 HC 汇总 · 保留两位小数">{summary.hc_available ? <CategoryColumns rows={summary.categories} metric="hc" /> : <p className="analytics-empty">品牌筛选下暂无对应 HC 口径</p>}<p className="chart-footnote">{summary.hc_note}{summary.categories.some(c => c.hc_missing) && ' 缺失 HC 的事项未计入。'}</p></Panel>
      </div>
      <Panel title="工作项月耗时" detail="用面积看投入，聚焦高耗时工作 · 支持搜索与选择" className="analytics-workload" action={<span className="chart-unit">小时 / 月</span>}><WorkloadTreemap rows={summary.work_items} /></Panel>
      <div className="analytics-source"><span>统计口径：{document.period_label}。归档记录不参与汇总。耗时由品牌工作明细计算，状态来自工作项。</span><span>数据版本 v{data.revision} · 中台独立维护</span></div>
    </div>}
  </section>;
}

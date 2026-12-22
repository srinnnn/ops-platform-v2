import React, { useEffect, useState } from 'react';
import { ApiError, coreRequest } from '../api/core';

const metrics = [
  ['created_task_count', '今日新建任务'],
  ['queued_task_count', '当前排队任务'],
  ['running_application_count', '有运行任务的应用数'],
] as const;
type Metric = typeof metrics[number][0];
type Values = Partial<Record<Metric, number | null>>;
type Coverage = {
  source?: string; brand_id?: string; application_id?: string; platform_wide?: boolean;
  metrics?: Partial<Record<Metric, string>>;
};
type Source = Values & {
  module_id: string; source: string; brand_id: string; application_id: string;
  status: string; as_of: string | null; coverage?: Coverage;
};
export const promotionBrand = 'b3fcfcc319ba669fae2a92780cc62601';
export const promotionApp = 'p3-bape-promotion-config';
type PromotionCounts = {
  tasks:number; processing:number; waiting:number; preview:number;
  exceptions:number; verified:number; mean_elapsed_seconds:number|null;
};
type Promotion = {
  as_of:string; brand_id:string; application_id:string; readonly:PromotionCounts; isolated:PromotionCounts;
};
type Summary = {
  promotion?:Promotion;
  date: string; timezone: string; sources: Source[]; totals: Values; coverage: Coverage;
};
const pilots = { P1: 'ops-p1-data', P4: 'ops-p4-review' } as const;
const modules = ['P1', 'P4'] as const;
const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
const timestamp = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium' });

function availableValue(values: Values | undefined, coverage: Coverage | undefined, metric: Metric) {
  const value = values?.[metric];
  return coverage?.platform_wide === false && coverage.metrics?.[metric] === 'AVAILABLE' &&
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function sourceRow(summary: Summary | null, module: keyof typeof pilots, now: number) {
  const matches = summary?.sources.filter(item => item?.module_id === module);
  const row = matches?.length === 1 && matches[0].source === pilots[module] ? matches[0] : undefined;
  const snapshot = row?.as_of ? Date.parse(row.as_of) : NaN;
  const scope = typeof row?.brand_id === 'string' && row.brand_id && typeof row.application_id === 'string' && row.application_id &&
    row.coverage?.source === row.source && row.coverage.brand_id === row.brand_id && row.coverage.application_id === row.application_id;
  const current = Number.isFinite(snapshot) && snapshot <= now + 15_000 && now - snapshot <= 300_000 &&
    summary?.timezone === 'Asia/Shanghai' && day.format(now) === summary.date && day.format(snapshot) === summary.date;
  const values = metrics.map(([key]) => {
    if (!scope || !current || !['AVAILABLE', 'PARTIAL'].includes(row.status)) return null;
    const value = availableValue(row, row.coverage, key);
    return key === 'running_application_count' && value !== null && value > 1 ? null : value;
  });
  return { module, row, scope, snapshot, values };
}

function validCounts(counts?:PromotionCounts) {
  if (!counts) return false;
  const {tasks, processing, waiting, preview, exceptions, verified, mean_elapsed_seconds:elapsed} = counts;
  const count = (value:number) => Number.isSafeInteger(value) && value >= 0;
  return [tasks,processing,waiting,preview,exceptions,verified].every(count) &&
    tasks === processing + waiting + preview + exceptions + verified &&
    (tasks === 0 ? elapsed === null : elapsed !== null && count(elapsed));
}

function promotionTable(summary:Summary|null) {
  const data = summary?.promotion;
  if (!data || data.brand_id !== promotionBrand || data.application_id !== promotionApp ||
      !validCounts(data.readonly) || !validCounts(data.isolated) || data.readonly.verified !== 0) return null;
  const at = Date.parse(data.as_of);
  const now = Date.now();
  if (summary?.timezone !== 'Asia/Shanghai' || !Number.isFinite(at) || at > now+15000 || now-at>300000 ||
      day.format(at)!==summary.date || day.format(now)!==summary.date) return null;
  const groups = [['商城只读',data.readonly],['隔离测试',data.isolated]] as const;
  return <section className="overview-brands" aria-label="BAPE 优惠活动">
    <header className="overview-heading"><h2>BAPE 优惠活动</h2>
      <span>今日有更新的任务 · 北京时间 <time dateTime={data.as_of}>{timestamp.format(at)}</time></span>
    </header>
    <div className="overview-table" tabIndex={0} role="region" aria-label="优惠活动任务明细">
      <table aria-label="优惠活动任务统计">
        <thead><tr>{['范围','任务数','处理中','待登录','已预览','需核对','复查通过','平均用时'].map(label =>
          <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{groups.map(([label,row])=><tr key={label}>
          <th scope="row">{label}</th><td>{row.tasks}</td><td>{row.processing}</td>
          <td>{row.waiting}</td><td>{row.preview}</td><td>{row.exceptions}</td>
          <td>{row===data.readonly?'—':row.verified}</td>
          <td>{row.mean_elapsed_seconds===null?'—':row.mean_elapsed_seconds+' 秒'}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <small>每项任务只计一次。用时从创建算到最近操作，含等待时间。只读核对和隔离测试均不计入实店业绩。</small>
  </section>;
}

type Filters = { brand?: string; moduleId?: string; compact?: boolean; promotionOnly?: boolean };
export default function TaskSummary({ brand = '', moduleId = '', compact = false, promotionOnly = false }: Filters = {}) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    function suspend() {
      request?.abort();
      clearTimeout(timer);
      setSummary(null);
      setError('');
      setLoading(true);
    }
    async function load() {
      suspend();
      if (document.hidden) return;
      const controller = new AbortController();
      request = controller;
      try {
        const path = promotionOnly ? '/statistics/task-summary?include_promotion=true' : '/statistics/task-summary';
        const data = await coreRequest<Summary>(path, { signal: controller.signal });
        if (!Array.isArray(data?.sources)) throw new ApiError(200, 'INVALID_RESPONSE');
        if (!controller.signal.aborted) {
          setSummary(data);
          const endOfDay = Date.parse(day.format(Date.now()) + 'T00:00:00+08:00') + 86400000;
          const now = Date.now();
          const expiries = data.sources.map(source => Date.parse(source?.as_of ?? '') + 300001 - now).filter(ms => ms > 0);
          timer = setTimeout(load, Math.max(1, Math.min(60000, endOfDay - now, ...expiries)));
        }
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure instanceof ApiError && [401, 403].includes(failure.status)
          ? failure.message : '任务统计暂不可用。');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    function restore(event: PageTransitionEvent) { if (event.persisted) void load(); }
    void load();
    document.addEventListener('visibilitychange', load);
    window.addEventListener('pagehide', suspend);
    window.addEventListener('pageshow', restore);
    return () => {
      request?.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', load);
      window.removeEventListener('pagehide', suspend);
      window.removeEventListener('pageshow', restore);
    };
  }, [refresh, promotionOnly]);
  if (promotionOnly) return promotionTable(summary);
  const rows = modules.map(module => sourceRow(summary, module, Date.now()));
  const visible = rows.filter(item => (!brand || (item.scope && item.row?.brand_id === brand)) &&
    (!moduleId || moduleId === item.module));
  if (compact) return <section aria-label="今日任务快照">
    <h3>今日任务快照（北京时间）</h3>
    {error && <p role="alert">{error}</p>}
    {loading ? <p role="status">正在读取任务统计…</p> : visible.length ? visible.map(item =>
      <div key={item.module}><h4>{item.module === 'P4' ? 'P4 复查' : 'P1 数据'}</h4>
        <dl>{metrics.map(([key, label], i) => <div key={key}><dt>{label}</dt><dd>{item.values[i] ?? '待确认'}</dd></div>)}</dl>
      </div>) : <p>当前范围暂无已接入的任务统计。</p>}
    <button className="dw-button" type="button" disabled={loading} onClick={() => setRefresh(value => value + 1)}>刷新任务看板</button>
  </section>;
  return <section aria-label="P1／P4 任务看板">
    <h3>P1／P4 任务看板</h3>
    {loading && <p role="status">正在读取任务统计…</p>}
    {error && <p role="alert">{error}</p>}
    <div className="admin-table-scroll"><table>
      <thead><tr><th scope="col">来源</th><th scope="col">覆盖范围</th><th scope="col">统计时点（北京时间）</th>
        {metrics.map(([key,label]) => <th scope="col" key={key}>{label}</th>)}</tr></thead>
      <tbody>{rows.map(({ module, row, scope, snapshot, values }) =>
        <tr key={module}><th scope="row">{module}</th><td>{scope && row ? `${row.brand_id} / ${row.application_id}` : '待确认'}</td>
          <td>{Number.isFinite(snapshot) ? <time dateTime={row?.as_of ?? undefined}>{timestamp.format(snapshot)}</time> : '待确认'}</td>
          {values.map((value, i) => <td key={metrics[i][0]}>{value ?? '待确认'}</td>)}</tr>)}</tbody>
      <tfoot><tr><th scope="row" colSpan={3}>两项试点合计</th>{metrics.map(([key], i) =>
        <td key={key}>{rows.every(row => row.values[i] !== null) ?
          availableValue(summary?.totals, summary?.coverage, key) ?? '待确认' : '待确认'}</td>)}</tr></tfoot>
    </table></div>
    <button type="button" disabled={loading} onClick={() => setRefresh(value => value + 1)}>刷新任务看板</button>
  </section>;
}

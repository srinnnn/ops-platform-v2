import {useEffect, useRef, useState} from 'react';
import {expired, RetentionExpired, reviewApi, ReviewError} from './api';
import {operations, roleNames} from './constants';
import type {Role, Task} from './types';

const states: Record<string, string> = {
  AWAITING_ORIGINAL: '原表归档待核实', PREPARED: '待采集', COLLECTING: '采集中', ARCHIVING_REPORT: '报告归档中',
  COMPLETED: '已完成', CANCELLED: '已取消', FAILED: '执行失败',
};
const metrics: Record<string, string> = {
  platform_rows: '平台行数', brand_rows: '品牌行数', processed: '已核验', not_processed: '未核验',
  brand_styles: '款号数', total: '合计', brand_invalid_rows: '无效行', counts: '核验结果',
  backend_counts: '后台统计', rule_counts: '规则核验', quantity_check: '数量核对', price_source_counts: '价格来源',
};

function Summary({summary}: {summary: Record<string, unknown>}) {
  const totals = Object.entries(metrics).flatMap(([key, label]) => {
    const value = summary[key];
    if (typeof value === 'number' || typeof value === 'string') return [label + ' ' + value];
    if (!value || typeof value !== 'object') return [];
    return Object.entries(value).filter(([, count]) => typeof count === 'number')
      .map(([name, count]) => label + ' · ' + name + ' ' + count);
  });
  return <div className="columbia-preview">
    <strong>{String(summary.status ?? '复查摘要')}</strong>
    <p>{totals.join('　')}</p>
  </div>;
}

export default function ColumbiaResultView({task}: {task: Task}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [gone, setGone] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => request.current?.abort(), [task]);
  const pruned = gone || task.retention_state === 'DETAIL_PRUNED';
  const originals = (Object.keys(roleNames) as Role[]).filter(role => task.originals?.[role]);
  const records = task.result?.records ?? [];
  const issues = task.result?.issues ?? [];
  async function download(kind: Role | 'report') {
    if (request.current || pruned) return;
    const controller = new AbortController();
    request.current = controller;
    setError('');
    setBusy(true);
    try {
      const file = await reviewApi(controller.signal).download(task, kind);
      controller.signal.throwIfAborted();
      const anchor = document.createElement('a');
      anchor.href = URL.createObjectURL(file.blob);
      anchor.download = file.name;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(anchor.href), 1000);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof RetentionExpired) setGone(true);
      else setError(reason instanceof ReviewError ? reason.message : '未能完成文件校验，请稍后重新下载。');
    } finally {
      request.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return <section className="columbia-review" aria-label="复查结果">
    <strong>{task.operation === 'fixed-price-custom' ? '一口价（自定义列）' : operations[task.operation]} · {states[task.state] ?? '状态待核实'}</strong>
    <p>任务编号 {task.task_id}</p>
    {task.summary && <Summary summary={task.summary}/>}
    {pruned ? <p role="status">{expired}</p> : <>
      {issues.length > 0 && <ul>{issues.slice(0, 10).map((item, i) => <li key={i}>{item.message}</li>)}</ul>}
      {records.length > 0 && <div className="columbia-scroll">
        <table><caption>明细预览（共 {records.length} 条，最多显示 20 条）</caption>
          <thead><tr><th>核验对象</th><th>结论</th><th>说明</th></tr></thead>
          <tbody>{records.slice(0, 20).map((row, index) => <tr key={index}>
            <td>{row.task_name || [row.coupon, row.style].filter(Boolean).join(' · ') || row.sku_id || row.product_id || index + 1}</td>
            <td>{row.status}</td><td>{row.reason || row.reasons?.join('、')}</td>
          </tr>)}</tbody>
        </table>
      </div>}
      <div className="columbia-actions">
        {originals.map(role => <button key={role} type="button" className="dw-button" disabled={busy}
          onClick={() => void download(role)}>下载{roleNames[role]}</button>)}
        {task.state === 'COMPLETED' && <button type="button" className="dw-button" disabled={busy}
          onClick={() => void download('report')}>下载复查报告</button>}
      </div>
      {busy && <p role="status">正在验证文件完整性…</p>}
      {error && <p role="alert">{error}</p>}
    </>}
  </section>;
}

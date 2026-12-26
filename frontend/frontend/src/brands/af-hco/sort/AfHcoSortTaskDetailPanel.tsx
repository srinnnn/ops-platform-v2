import {useEffect, useRef, useState} from 'react';
import type {WorkbenchDetailContext} from '../../../workspace/appRegistry';
import {explain, RetentionExpired} from '../api';
import {retentionNotice} from '../constants';
import {detail, download, grades, type Plan} from './api';

export const notice = '只读预览与导出，不修改 Pioneer 后台。';

export function Result({plan, canDownload}: {plan: Plan; canDownload: boolean}) {
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function save() {
    if (!plan.result_file || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setMessage('');
    try {
      await download(plan.brand_id, plan.result_file, controller.signal);
    } catch (error) {
      if (error instanceof RetentionExpired) setExpired(true);
      else if (!controller.signal.aborted) setMessage(explain(error));
    } finally {
      request.current = null;
      setBusy(false);
    }
  }

  return <section className="af-sort-result" aria-label="新品排序方案">
    <h4>{plan.listing_date} · {plan.summary.new_products} 件新品</h4>
    <p>共 {plan.summary.groups} 个分类，{plan.summary.changed_groups} 个分类有变化</p>
    {expired || plan.retention_state === 'DETAIL_PRUNED' ? <p role="status">{retentionNotice}</p> : <>
      {plan.groups?.map(group => <details key={group.category} open>
        <summary>{group.category} · {group.changed === null ? '待核对' : group.changed ? '顺序有变化' : '顺序不变'}</summary>
        <p>新品分级</p>
        <pre>{group.ordered_new_products.map(p => p.code + ' · ' + grades[p.grade] + ' · 第 ' + p.source_row + ' 行').join('\n')}</pre>
        <p>原顺序</p><pre>{group.before_order.join(' → ') || '暂无商品'}</pre>
        {group.proposed_order ? <><p>建议顺序</p><pre>{group.proposed_order.join(' → ')}</pre></> :
          <p role="alert">该分类的排序规则尚未发布，请核实后重新预览。</p>}
      </details>)}
      {plan.state === 'ARCHIVE_PENDING' && <p role="status">归档待确认，请保留原单并稍后核对。</p>}
      {plan.state === 'COMPLETED' && <>
        <p>归档完成。明细和导出文件保留 180 天，核心结论摘要永久保留。</p>
        {!canDownload ? <p>如需下载，请联系管理员开通文件下载权限。</p> :
          plan.result_file && <button type="button" onClick={save} disabled={busy}>
            {busy ? '正在校验文件…' : '下载排序表 XLSX'}
          </button>}
      </>}
    </>}
    {message && <p role="alert">{message}</p>}
  </section>;
}

export function ArchivedPlan({brand, id, employee, canDownload}: {
  brand: string; id: string; employee?: string; canDownload: boolean;
}) {
  const [plan, setPlan] = useState<Plan>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setPlan(undefined);
    detail(brand, id, controller.signal, employee)
      .then(data => { if (!controller.signal.aborted) setPlan(data); })
      .catch(reason => { if (!controller.signal.aborted) setError(explain(reason)); });
    return () => controller.abort();
  }, [brand, id, employee]);
  if (error) return <p role="alert">{error}</p>;
  if (plan?.task_id !== id || plan.brand_id !== brand) return <p role="status">正在核对排序原单…</p>;
  return <Result key={id} plan={plan} canDownload={canDownload}/>;
}

export default function AfHcoSortTaskDetailPanel({row, application}: WorkbenchDetailContext) {
  return <section className="af-sort">
    <p>{notice}</p>
    <ArchivedPlan brand={row.brand_id} id={row.task_id} canDownload={application.actions.includes('file.download')}/>
  </section>;
}

import {useEffect, useRef, useState} from 'react';
import type {WorkbenchDetailContext} from '../../../workspace/appRegistry';
import {explain, RetentionExpired} from '../api';
import {retentionNotice} from '../constants';
import {clearance, download, modes, type Archive, type Plan} from './api';

export const notice = '仅只读预览与导出，不修改 Pioneer 后台。';

export function Result({plan, canDownload}: {plan: Plan; canDownload: boolean}) {
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function save(file: Archive) {
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setMessage('');
    try {
      await download(plan.brand_id, file, controller.signal);
    } catch (reason) {
      if (reason instanceof RetentionExpired) setExpired(true);
      else if (!controller.signal.aborted) setMessage(explain(reason));
    } finally { setBusy(false); }
  }

  const pruned = expired || plan.retention_state === 'DETAIL_PRUNED';
  return <section className="af-clearance-result" aria-label="清仓方案">
    <h4>{modes[plan.mode]} · {plan.target_category}</h4>
    <p>{plan.category_date} · 纳入 {plan.member_count} 件，排除 {plan.excluded_count} 行</p>
    {pruned ? <p role="status">{retentionNotice}</p> : <>
      {!!plan.categories?.length && <details>
        <summary>合并来源（{plan.categories.length} 个分类）</summary>
        <pre>{plan.categories.map(c => c.name + ' · ' + c.member_count + ' 件').join('\n')}</pre>
      </details>}
      {!!plan.excluded_rows?.length && <details open>
        <summary>请核对未纳入的商品及原因</summary>
        <pre>{plan.excluded_rows.map(r => '第 ' + r.source_row + ' 行 · ' + r.code + ' · ' + r.reason).join('\n')}</pre>
      </details>}
      {plan.batches?.map((codes, index) => <details key={index} open={index === 0}>
        <summary>第 {index + 1} 批 · {codes.length} 件</summary>
        <pre>{codes.join('\n')}</pre>
      </details>)}
      {plan.state === 'ARCHIVE_PENDING' && <p role="status">归档待确认，请保留原单，稍后核对。</p>}
      {plan.state === 'COMPLETED' && <>
        <p>归档完成。原表和完整明细保留 180 天，核心结论摘要永久保留。</p>
        {!canDownload ? <small>如需下载，请联系管理员开通文件下载权限。</small> :
          <div className="af-clearance-actions">
            {plan.result_file && <button type="button" disabled={busy}
              onClick={() => save(plan.result_file!)}>下载配置表 XLSX</button>}
            {plan.original_file && <button type="button" disabled={busy}
              onClick={() => save(plan.original_file!)}>下载原表 · {plan.original_file.name}</button>}
          </div>}
      </>}
    </>}
    {message && <p role="alert">{message}</p>}
  </section>;
}

export function ArchivedPlan({brand, id, canDownload}: {brand: string; id: string; canDownload: boolean}) {
  const [plan, setPlan] = useState<Plan>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setPlan(undefined);
    clearance(brand, controller.signal, {id})
      .then(data => { if (!controller.signal.aborted) setPlan(data); })
      .catch(reason => { if (!controller.signal.aborted) setError(explain(reason)); });
    return () => controller.abort();
  }, [brand, id]);
  if (error) return <p role="alert">{error}</p>;
  if (plan?.task_id !== id || plan.brand_id !== brand) return <p role="status">正在核对清仓原单…</p>;
  return <Result key={id} plan={plan} canDownload={canDownload}/>;
}

export default function AfHcoClearanceTaskDetailPanel({row, application}: WorkbenchDetailContext) {
  return <section className="af-clearance">
    <p>{notice}</p>
    <ArchivedPlan brand={row.brand_id} id={row.task_id} canDownload={application.actions.includes('file.download')}/>
  </section>;
}

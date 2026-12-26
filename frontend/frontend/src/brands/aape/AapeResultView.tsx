import {useEffect, useRef, useState} from 'react';
import {aapeReviewApi, AapeReviewError, fileMeta, RetentionExpiredError, selectAapeResult} from './api';
import type {PreviewRow, ReviewConfig, Task} from './types';

const verdicts: Record<string, string> = {
  PASS: '全部一致', DIFFERENCES: '发现价格差异', INCOMPLETE: '核验未完整，需核查',
};
const metrics = {
  input_rows: '输入行数', catalog_products: '商品总数', catalog_skus: 'SKU 总数', compared_skus: '已比对 SKU',
  matched_skus: '一致 SKU', different_skus: '差异 SKU', issues: '异常条数',
} as const;
const titles: Record<string, string> = {
  source_row: '原表行', code: '原表编码', product_code: '商品编码', sku_code: 'SKU 编码', product_id: '商品编号',
  sku_id: '规格编号', current_price: '销售价', target_price: '目标价', tag_price: '吊牌价', reason: '异常原因', state: '状态',
};
const labels: Record<string, string> = {
  INVALID_CODE: '编码无效', INVALID_PRODUCT: '商品编码无效', PRICE_FORMULA: '目标价含公式', INVALID_PRICE: '目标价无效',
  DUPLICATE_CODE: '编码重复', NOT_FOUND: '未找到对应商品或规格', PRODUCT_MISMATCH: '商品归属不符', SKU_DISABLED: '规格已禁用',
  NOT_LISTED: '未上架', ABNORMAL_STATUS: '商品状态异常', MULTIPLE_PRICES: '同一编码存在多个价格',
  INVALID: '数据无效', INCOMPLETE: '核验未完整', MISMATCH: '价格差异',
};
const states: Record<string, string> = {
  PREPARED: '待盘点', INVENTORY_READY: '盘点完成', EXPORT_SUBMITTING: '正在核对导出请求',
  EXPORT_SUBMITTED: '已提交导出', COMPLETED: '已完成', EXECUTION_COMPLETED: '已完成',
  EXPORT_FAILED: '导出失败', CANCELLED: '已取消', FAILED: '失败', QUEUED: '排队中', INCOMPLETE: '核验未完整',
};
export const stateLabel = (row: Task) => states[row.state] ?? '待核实';

function Preview({rows, title}: {rows: PreviewRow[]; title: string}) {
  const fields = [...new Set(rows.flatMap(row => Object.keys(row)))];
  const value = (row: PreviewRow, key: string) => {
    const raw = String(row[key] ?? '—');
    return ['reason', 'state'].includes(key) ? raw.split(',').map(v => labels[v] ?? v).join('、') : raw;
  };
  return <div className="aape-scroll" tabIndex={0}>
    <table aria-label={title}><thead><tr>{fields.map(key => <th key={key}>{titles[key] ?? key}</th>)}</tr></thead>
      <tbody>{rows.map((row, i) => <tr key={i}>
        {fields.map(key => <td key={key}>{value(row, key)}</td>)}
      </tr>)}</tbody></table>
  </div>;
}

type ResultProps = {row: Task; scope: ReviewConfig};
type Kind = 'original' | 'report';
function Downloads({row, scope}: ResultProps) {
  const running = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [expired, setExpired] = useState<Kind[]>([]);
  const [error, setError] = useState('');
  useEffect(() => () => running.current?.abort(), []);
  async function download(kind: Kind) {
    if (running.current) return;
    const controller = new AbortController();
    const {signal} = controller;
    running.current = controller;
    setBusy(true);
    setError('');
    try {
      const api = aapeReviewApi(scope, signal);
      const {blob, name} = await (kind === 'original' ? api.downloadOriginal(row) : api.downloadReport(row));
      signal.throwIfAborted();
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (err) {
      if (signal.aborted) return;
      if (err instanceof RetentionExpiredError) setExpired(prev => [...prev, kind]);
      else setError(err instanceof AapeReviewError ? err.message : '下载中断，请检查网络后重试。');
    } finally {
      running.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }
  return <>
    <div className="aape-actions">{(['original', 'report'] as const).map(kind => fileMeta(row, kind) &&
      <button type="button" className="dw-button" key={kind} disabled={busy || expired.includes(kind)}
        onClick={() => void download(kind)}>{kind === 'original' ? '下载完整原表' : '下载完整核价报告包'}
        {expired.includes(kind) && '（已过期）'}</button>)}</div>
    {expired.length > 0 && <p role="status">文件已过 180 天保留期，仍可查看永久核价结论。</p>}
    {error && <p role="alert">{error}</p>}
  </>;
}

export default function AapeResultView({row, scope}: ResultProps) {
  const pruned = row.retention_state === 'DETAIL_PRUNED';
  const result = selectAapeResult(row, pruned);
  const verdict = result?.verification_result ?? '';
  const differences = result?.differences_preview ?? [];
  const exceptions = result?.exceptions_preview ?? [];
  const [issues, setIssues] = useState(!differences.length && !!exceptions.length);
  const rows = issues ? exceptions : differences;
  return <section className="aape-review" aria-label="AAPE 核价结果">
    <h3>{scope.store_name}（{scope.shop_id}） · {stateLabel(row)}</h3>
    <p>任务编号 {row.task_id}</p>
    {result && <>
      <strong className="aape-verdict" data-result={verdict}>{verdicts[verdict] ?? '结论待核实'}</strong>
      <dl className="aape-grid">{(Object.keys(metrics) as (keyof typeof metrics)[]).map(key =>
        <div key={key}><dt>{metrics[key]}</dt><dd>{result[key] ?? '—'}</dd></div>)}</dl>
    </>}
    {pruned ? <p role="status">明细与文件已过 180 天保留期，仅保留永久核价结论摘要。</p> : <>
      {result && (differences.length + exceptions.length > 0) && <>
        <div className="aape-actions">
          <button className="dw-button" type="button" aria-pressed={!issues} onClick={() => setIssues(false)}>差异预览（{differences.length}）</button>
          <button className="dw-button" type="button" aria-pressed={issues} onClick={() => setIssues(true)}>异常预览（{exceptions.length}）</button>
        </div>
        {rows.length ? <Preview rows={rows} title={issues ? '异常明细' : '差异明细'}/> : <p>暂无此类明细。</p>}
      </>}
      <Downloads scope={scope} key={row.task_id} row={row}/>
    </>}
  </section>;
}

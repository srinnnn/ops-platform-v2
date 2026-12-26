import {useMemo, useState} from 'react';
import {RapidoReviewError, RetentionExpiredError, saveBlob, selectRapidoResult} from './api';
import {RAPIDO_EXECUTION_CONTRACT, operationNames, retentionMessage} from './constants';
import {canCancelRapidoTask, collectPrepared, isActiveRapidoTask, updateOriginal, type Run} from './recovery';
import {CouponReviewPanel, couponNotice} from './RapidoCouponPanel';
import {PromotionReport, StandardView} from './RapidoPromotionPanel';
import type {ArchivedFile, Handling, ReviewRow, Task} from './types';

const states: Record<string, string> = {
  PREPARED: '待取数', REVIEWING: '待人工复核', COMPLETED: '已完成', EXECUTION_COMPLETED: '已完成',
  CANCELLED: '已取消', FAILED: '失败', CONFIRMED: '已确认', RUNNING: '执行中',
};
const outcomes: Record<string, string> = {PASS: '通过', FAIL: '有问题', UNKNOWN: '待核实', DIFFERENCES: '存在差异'};
const labels: Record<string, string> = {
  name: '活动名称', kind: '优惠类型', starts_at: '开始时间', ends_at: '结束时间', tier_count: '阶梯数',
  code_count: '参加货号数', excluded_count: '排除货号数', exclusion: '排除范围', coupon_count: '优惠券数',
  passed: '通过', problem: '有问题', total: '总数', issues: '异常数', count: '数量', rows: '行数',
  complete: '复核完整', reviewed: '已确认', problems: '有问题', spus: '款号数', skus: 'SKU 数',
  result_sha256: '结论摘要值',
  consistent: '一致项', sourceOnly: '后台缺失款号数', difference_count: '差异项', issue_count: '待核项',
  missing_count: '少选货号数', extra_count: '多选货号数', excluded_selected_count: '应排除却已选数',
};
export function taskLabel(task: Task) {
  const name = task.operation && operationNames[task.operation] || '历史复核';
  return name + ' · ' + (states[task.state] ?? '待核实');
}

function cell(value: unknown): string {
  if (value && typeof value === 'object') {
    if ('sheet' in value && 'row' in value) {
      return String(value.sheet) + ' ' + ('cell' in value ? value.cell : '第 ' + value.row + ' 行');
    }
    if (Array.isArray(value)) return value.map(cell).join('、');
    return Object.entries(value).map(([key, val]) => (labels[key] ?? key) + ' ' + cell(val)).join('，');
  }
  return typeof value === 'boolean' ? value ? '是' : '否' : String(value ?? '');
}

const columns = {status: '结论', key: '货号 / 款号', sku: 'SKU', field: '字段', expected: '应为',
  actual: '实际', reason: '原因', source: '依据位置', target: '复核位置'};
const fields = Object.keys(columns) as (keyof typeof columns)[];
function csvField(value: unknown) {
  const text = cell(value);
  const safe = /^[\s\uFEFF]*[=+@-]|^[\r\n\t]/.test(text) ? "'" + text : text;
  return '"' + safe.replace(/"/g, '""') + '"';
}
function exportRows(task: Task, rows: ReviewRow[]) {
  const lines = rows.map(row => fields.map(key => csvField(row[key])).join(','));
  const data = '\uFEFF' + [Object.values(columns).join(','), ...lines].join('\r\n');
  saveBlob(new Blob([data], {type: 'text/csv;charset=utf-8'}), '复核明细-' + task.task_id + '.csv');
}

type Handle = (itemKey: string, handling: Handling) => void;
function IssueCheck({itemKey, saved, handle, before}: {
  itemKey: string; saved?: Handling; handle: Handle; before: boolean;
}) {
  const [note, setNote] = useState(saved?.note ?? '');
  return <div className="rr-handling">
    {before && <input type="text" aria-label={itemKey + ' 特殊要求'} placeholder="特殊要求（选填）" value={note}
      disabled={saved?.handled} onChange={event => setNote(event.target.value)}/>}
    <label><input type="checkbox" checked={!!saved?.handled}
      onChange={event => handle(itemKey, {handled: event.target.checked, note})}/>已处理</label>
  </div>;
}

function ReviewTable({task, rows, handle}: {task: Task; rows: ReviewRow[]; handle?: Handle}) {
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  // Source row IDs keep repeated SKU/field conflicts distinct across filters and pages.
  const handlingKeys = useMemo(() => {
    const keys = new Map<ReviewRow, string>();
    if (!handle && !task.issue_handling) return keys;
    const seen = new Set<string>();
    rows.forEach((row, index) => {
      const key = row.item_key ?? [row.sku || row.key || row.id, row.field].join('|');
      keys.set(row, seen.has(key) ? key + '|' + (row.id ?? index + 1) : key);
      seen.add(key);
    });
    return keys;
  }, [rows, !!handle, task.issue_handling]);
  const statuses = useMemo(() => Array.from(new Set(rows.map(row => row.status))), [rows]);
  const selected = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter(row => (!filter || row.status === filter) &&
      (!needle || fields.some(key => cell(row[key]).toLowerCase().includes(needle))));
  }, [rows, query, filter]);
  const pageSize = 100;
  const hasHandling = !!handle || !!task.issue_handling;
  return <>
    <div className="rr-grid">
      <label>筛选结论<select value={filter} onChange={event => {setFilter(event.target.value); setPage(0);}}>
        <option value="">全部结论</option>
        {statuses.map(status => <option key={status}>{status}</option>)}
      </select></label>
      <label>搜索明细<input type="search" placeholder="款号、SKU、字段或原因" value={query}
        onChange={event => {setQuery(event.target.value); setPage(0);}}/></label>
    </div>
    <div className="rr-row">
      <span>共 {selected.length} 条</span>
      {selected.length > pageSize && <label>页码<select value={page} onChange={e => setPage(Number(e.target.value))}>
        {Array.from({length: Math.ceil(selected.length / pageSize)}, (_, i) => <option key={i} value={i}>{i + 1}</option>)}
      </select></label>}
      <button className="dw-button" type="button" disabled={!selected.length} onClick={() => exportRows(task, selected)}>导出 CSV</button>
    </div>
    {!!selected.length && <div className="rr-scroll" tabIndex={0} key={page}>
      <table aria-label="逐条复核明细"><thead><tr>
        {hasHandling && <th>人工处理</th>}
        {Object.values(columns).map(label => <th key={label}>{label}</th>)}
      </tr></thead><tbody>
        {selected.slice(page * pageSize, (page + 1) * pageSize).map((row, i) => {
          const itemKey = handlingKeys.get(row) ?? '';
          const saved = task.issue_handling?.[itemKey];
          return <tr key={itemKey + '-' + (row.id ?? i)}>
            {hasHandling && <td>{handle ?
              <IssueCheck itemKey={itemKey} before={task.operation === 'listing_before'} saved={saved} handle={handle}/> :
              saved?.handled ? '已处理 ' + (saved.note ?? '') : '—'}</td>}
            {fields.map(key => <td key={key} data-alert={key === 'status' && row.status !== '一致'}>{cell(row[key]) || '—'}</td>)}
          </tr>;
        })}
      </tbody></table>
    </div>}
  </>;
}

function filesOf(task: Task): ArchivedFile[] {
  if (Array.isArray(task.files)) return task.files;
  if (task.files) return Object.entries(task.files).map(([role, file]) => ({role, ...file}));
  return task.file_archive?.inputs?.files ?? (task.original_file ? [task.original_file] : []);
}

interface Props {
  task: Task;
  run: Run;
  onTask: (task: Task) => void;
  editable: boolean;
}
export default function RapidoResultView({task, run, onTask, editable}: Props) {
  const [expired, setExpired] = useState(false);
  const pruned = expired || task.retention_state === 'DETAIL_PRUNED';
  const legacy = task.execution_contract !== RAPIDO_EXECUTION_CONTRACT;
  const writable = editable && !legacy && !pruned;
  const active = writable && isActiveRapidoTask(task);
  const result = pruned ? task.summary : selectRapidoResult(task);
  const outcome = task.summary?.outcome ?? result?.comparison?.outcome ?? result?.outcome ?? task.review_result?.outcome;
  const counts = result?.counts ?? task.summary?.counts;
  const rows = useMemo(() => {
    if (!result?.sourceOnly?.length) return result?.results;
    const missing = result.sourceOnly.map(key => ({
      key, status: '缺失', field: '价格', reason: '价格更新表中有该款号，后台商品导出表中未找到。',
    }));
    return [...(result.results ?? []), ...missing];
  }, [result]);
  const facts = Object.entries(task.summary ?? {}).filter(([name]) => !['outcome', 'counts', 'results', 'records'].includes(name));
  const canHandle = writable && task.state === 'COMPLETED' && (task.operation === 'listing_before' || task.operation === 'listing_after');
  const canReview = active && task.operation === 'coupon' && task.state === 'REVIEWING';
  function download(file: ArchivedFile) {
    run('正在授权并校验原表…', async api => {
      try {
        const blob = await api.download(task, file);
        api.signal.throwIfAborted();
        saveBlob(blob, file.filename ?? file.name ?? '复核原表.xlsx');
      } catch (reason) {
        if (reason instanceof RetentionExpiredError) setExpired(true);
        else throw reason;
      }
    });
  }
  function resume(cancel: boolean) {
    run(cancel ? '正在核对取消条件…' : '正在核对原单并只读取数…', async api => {
      const latest = await api.getTask(task.task_id);
      onTask(latest);
      if (latest.state !== 'PREPARED' || !isActiveRapidoTask(latest)) return;
      if (cancel) {
        if (!canCancelRapidoTask(latest)) throw new RapidoReviewError('原单已开始采集，无法取消。');
        await updateOriginal(api, latest, onTask, () => api.cancelCoupon(latest.task_id));
      } else {
        await collectPrepared(api, latest, onTask, true);
      }
    }, true);
  }
  return <section className="rr-card" aria-label="复核结果">
    <h4>{taskLabel(task)}</h4>
    <p>任务编号　{task.task_id}</p>
    {legacy && <p>历史任务，仅供查阅。</p>}
    {pruned && <p role="status" className="rr-warning">{retentionMessage}</p>}
    {task.scope && <p>{task.scope.name} · 活动编号 {task.scope.rule_id}
      {task.version && ' · 第 ' + task.version + ' 版'}
      {task.expected_standard_version != null && ' · 依据第 ' + task.expected_standard_version + ' 版'}</p>}
    {outcome && <strong>核心结论　{outcomes[outcome] ?? outcome}</strong>}
    {counts && <dl className="rr-stats">{Object.entries(counts).map(([label, count]) =>
      <div key={label}><dt>{label}</dt><dd>{count}</dd></div>)}</dl>}
    {!!facts.length && <dl className="rr-facts">{facts.map(([label, value]) =>
      <div key={label}><dt>{labels[label] ?? label}</dt><dd>{cell(value)}</dd></div>)}</dl>}
    {!pruned && <>
      {active && task.state === 'PREPARED' && <>
        <p>{task.operation === 'coupon' ? couponNotice : '将通过 Chrome 插件只读获取本场活动、已选货号和品牌归属。'}</p>
        {task.coupon_ids && <p>已冻结优惠券 ID　{task.coupon_ids.join('、')}</p>}
        <div className="rr-row">
          <button type="button" className="dw-button rr-primary" onClick={() => resume(false)}>继续原单取数</button>
          {canCancelRapidoTask(task) && <button type="button" className="dw-button" onClick={() => resume(true)}>取消任务</button>}
        </div>
      </>}
      {task.content && task.coverage && <StandardView content={task.content} coverage={task.coverage}/>}
      {result?.comparison && <PromotionReport comparison={result.comparison} result={result}/>}
      {result?.records && <CouponReviewPanel key={task.revision} task={task} save={canReview ? (reviews, finalize) =>
        run(finalize ? '正在定稿…' : '正在保存人工确认…', async api => {
          await updateOriginal(api, task, onTask, () => api.saveReviews(task.task_id, task.revision, reviews, finalize));
        }, true) : undefined}/>}
      {!!result?.sourceOnly?.length && <p className="rr-warning">后台缺失款号　{result.sourceOnly.join('、')}</p>}
      {rows && <ReviewTable task={task} rows={rows} handle={canHandle ? (key, handling) =>
        run('正在保存处理记录…', async api => {
          await updateOriginal(api, task, onTask, () => api.handleIssue(task.task_id, key, handling));
        }, true) : undefined}/>}
      <div className="rr-row">{filesOf(task).filter(file => !['capture', 'report', 'result'].includes(file.role ?? '')).map((file, i) =>
        <button className="dw-button" type="button" key={file.file_id ?? i} onClick={() => download(file)}>
          下载原表 · {file.name ?? file.filename ?? file.role}
        </button>)}</div>
    </>}
  </section>;
}

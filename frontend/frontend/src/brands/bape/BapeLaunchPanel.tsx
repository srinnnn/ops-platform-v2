import {useEffect, useRef, useState} from 'react';
import type {WorkbenchLaunchContext} from '../../workspace/appRegistry';
import {platformTasksChanged} from '../../api/platformTasks';
import {bapeReviewApi, BapeReviewError, MappingRejectedError, type ReviewApi} from './api';
import BapeMappingForm from './BapeMappingForm';
import BapeResultView, {stateLabel} from './BapeResultView';
import {ReviewDetail} from './BapeTaskDetailPanel';
import {bapeScope} from './constants';
import {canCancelBapeTask, isActiveBapeTask, ledgerKey, prepare, recover, resolveResumeAction, runReview} from './recovery';
import type {Inspection, Mapping, Task} from './types';

type Upload = {file: File; inspection: Inspection};
const unknown = '结果尚未确认，请核对原单和智慧商城导出记录，勿重复提交。';
const explain = (err: unknown) => err instanceof BapeReviewError ? err.message : unknown;

export default function BapeLaunchPanel({employee, plannedTime, sensitive}: WorkbenchLaunchContext) {
  const [history, setHistory] = useState<Task[]>([]);
  const [selected, select] = useState('');
  const [active, setActive] = useState<Task>();
  const [result, setResult] = useState<Task>();
  const [upload, setUpload] = useState<Upload>();
  const [busy, setBusy] = useState('正在核对原单…');
  const [error, setError] = useState('');
  const [verified, setVerified] = useState(false);
  const [attempt, retry] = useState(0);
  const running = useRef<AbortController | null>(null);
  const blocked = sensitive || !!plannedTime;
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    running.current = controller;
    setVerified(false);
    setBusy('正在核对原单…');
    setError('');
    async function load() {
      if (!employee) throw new BapeReviewError('请重新登录后核对任务。');
      const data = await recover(bapeReviewApi(bapeScope, signal), employee, signal);
      signal.throwIfAborted();
      setHistory(data.history);
      setActive(data.active);
      setResult(data.active ? undefined : data.original);
      setVerified(true);
    }
    void load().catch(err => {
      if (!signal.aborted) setError(explain(err));
    }).finally(() => {
      if (!signal.aborted) { running.current = null; setBusy(''); }
    });
    return () => { controller.abort(); running.current?.abort(); };
  }, [employee, attempt]);

  async function inspect(file: File) {
    if (running.current) return;
    const controller = new AbortController();
    const {signal} = controller;
    running.current = controller;
    setBusy('正在预览原表…');
    setError('');
    setUpload(undefined);
    try {
      const inspection = await bapeReviewApi(bapeScope, signal).inspectWorkbook(file);
      if (!signal.aborted) setUpload({file, inspection});
    } catch (err) {
      if (!signal.aborted) setError(err instanceof BapeReviewError ? err.message : '预览失败，请检查网络和原表后重新选择。');
    } finally {
      if (!signal.aborted) { running.current = null; setBusy(''); }
    }
  }

  async function execute(action: 'create' | 'resume' | 'cancel', mapping?: Mapping) {
    if (running.current || !verified || blocked) return;
    const controller = new AbortController();
    running.current = controller;
    const {signal} = controller;
    const api = bapeReviewApi(bapeScope, signal);
    setBusy('正在核对原单…');
    setError('');
    try {
      if (!navigator.locks?.request) throw new BapeReviewError('请使用支持多窗口任务保护的 Chrome 浏览器。');
      await navigator.locks.request(ledgerKey(employee), {ifAvailable: true}, async lock => {
        signal.throwIfAborted();
        if (!lock) throw new BapeReviewError('其他窗口正在处理本店核价，请回到原窗口核对。');
        const data = await recover(api, employee, signal);
        signal.throwIfAborted();
        setHistory(data.history);
        let row: Task;
        if (action === 'create') {
          if (data.active) {
            setActive(data.active);
            setUpload(undefined);
            return;
          }
          if (!upload || !mapping) return;
          setBusy('正在保存原表与核价任务…');
          row = await prepare(api, employee, upload.file, upload.inspection.sha256, mapping, signal);
          signal.throwIfAborted();
          setUpload(undefined);
          setResult(undefined);
          setActive(row);
          if (row.state !== 'PREPARED') return;
        } else {
          if (!active || data.active?.task_id !== active.task_id) throw new BapeReviewError(unknown);
          row = await latest(api, active);
          signal.throwIfAborted();
          setActive(row);
          if (action === 'cancel') {
            if (!canCancelBapeTask(row)) throw new BapeReviewError(unknown);
            const cancelled = await api.updateExportState(row.task_id, {phase: 'CANCELLED'});
            if (cancelled.state !== 'CANCELLED') throw new BapeReviewError(unknown);
            finish(cancelled);
            return;
          }
        }
        const done = await runReview(api, row, signal, (next, message) => {
          if (!signal.aborted) { setActive(next); setBusy(message); }
        });
        if (isActiveBapeTask(done)) throw new BapeReviewError(unknown);
        finish(done);
      });
    } catch (err) {
      if (!signal.aborted) {
        setError(explain(err));
        setVerified(err instanceof MappingRejectedError);
      }
    } finally {
      if (!signal.aborted) { running.current = null; setBusy(''); }
    }
    function finish(done: Task) {
      signal.throwIfAborted();
      setActive(undefined);
      setResult(done);
      setHistory(rows => [done, ...rows.filter(row => row.task_id !== done.task_id)]);
      window.dispatchEvent(new Event(platformTasksChanged));
    }
  }

  return <section className="bape-review" aria-label="BAPE 核价复查">
    <h3>BAPE 店铺 22 · 核价复查</h3>
    <p>将通过您的 Chrome 浏览器插件从智慧商城 BAPE 店铺（22）导出一次全部商品与规格，仅用于只读核价，不修改商品价格。</p>
    {blocked && <p role="alert">本次只读核价需立即执行，请核对执行时间与敏感操作选项。</p>}
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert">{error}</p>}
    {!busy && !verified && <button type="button" className="dw-button" onClick={() => retry(n => n + 1)}>重新核对原单</button>}
    {active && <section className="bape-card">
      <h4>继续原单 · {stateLabel(active)}</h4>
      <p>任务编号 {active.task_id}</p>
      <p>{canCancelBapeTask(active) && verified && !busy ? '请继续原单或取消本次核价，再创建新任务。'
        : '已保留原单，请勿重复导出。'}</p>
      {verified && !busy && <div className="bape-actions">
        {resolveResumeAction(active) === 'NONE' ? <p>请联系管理员核实任务状态。</p> :
          <button type="button" className="dw-button" disabled={blocked} onClick={() => void execute('resume')}>继续原单核价</button>}
        {canCancelBapeTask(active) && <button type="button" className="dw-button" disabled={blocked}
          onClick={() => void execute('cancel')}>取消本次核价</button>}
      </div>}
    </section>}
    {result && <BapeResultView key={result.task_id} row={result}/>}
    {verified && !active && <div className="bape-card">
      <label>选择目标价原表（.xlsx，最大 20 MiB）
        <input type="file" accept=".xlsx" disabled={!!busy || blocked} onChange={e => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void inspect(file);
        }}/>
      </label>
      {upload && <><p>{upload.file.name}</p><BapeMappingForm inspection={upload.inspection} disabled={!!busy || blocked}
        onConfirm={mapping => void execute('create', mapping)}/></>}
    </div>}
    {!!history.length && <details><summary>核价历史（{history.length}）</summary>
      <ul>{history.map(row => <li key={row.task_id}>
        <button type="button" className="dw-button" aria-pressed={selected === row.task_id}
          onClick={() => select(row.task_id)}>{row.created_at && new Date(row.created_at).toLocaleString('zh-CN')} · {stateLabel(row)} · {row.task_id}</button>
      </li>)}</ul>
      {selected && <ReviewDetail key={selected} taskId={selected}/>}
    </details>}
  </section>;
}

async function latest(api: ReviewApi, previous: Task) {
  const row = await api.getTask(previous.task_id);
  if (row.employee_id !== previous.employee_id || !isActiveBapeTask(row) ||
      !canCancelBapeTask(previous) && canCancelBapeTask(row)) throw new BapeReviewError(unknown);
  return row;
}

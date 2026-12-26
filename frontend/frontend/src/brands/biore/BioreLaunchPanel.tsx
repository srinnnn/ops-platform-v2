import {useEffect, useRef, useState} from 'react';
import {platformTasksChanged} from '../../api/platformTasks';
import type {WorkbenchLaunchContext} from '../../workspace/appRegistry';
import {bioreApi, MappingRejected, ReviewError, uncertain} from './api';
import BioreMappingForm from './BioreMappingForm';
import BioreResultView, {stateLabel} from './BioreResultView';
import {ReviewDetail} from './BioreTaskDetailPanel';
import {ledgerKey, prepare, prepared, recover, runReview, terminal} from './recovery';
import type {Inspection, Mapping, Task} from './types';

type Action = 'recover' | 'create' | 'start' | 'cancel';
type Upload = {file: File; inspection: Inspection};

export default function BioreLaunchPanel(props: WorkbenchLaunchContext) {
  return <Launch key={props.employee} {...props}/>;
}

function Launch({employee, sensitive, plannedTime}: WorkbenchLaunchContext) {
  const [active, setActive] = useState<Task>();
  const [result, setResult] = useState<Task>();
  const [history, setHistory] = useState<Task[]>([]);
  const [selected, select] = useState('');
  const [upload, setUpload] = useState<Upload>();
  const [busy, setBusy] = useState('正在核对原单…');
  const [error, setError] = useState('');
  const [verified, setVerified] = useState(false);
  const [poll, setPoll] = useState(false);
  const running = useRef<AbortController | null>(null);
  const blocked = sensitive || !!plannedTime;

  useEffect(() => {
    void execute('recover');
    return () => {
      running.current?.abort();
      running.current = null;
    };
  }, [employee]);

  useEffect(() => {
    if (!poll || busy) return;
    const timer = window.setTimeout(() => void execute('recover'), 10000);
    return () => clearTimeout(timer);
  }, [poll, busy, blocked]);

  async function inspect(file: File) {
    if (running.current || blocked || !verified || active) return;
    const controller = new AbortController();
    running.current = controller;
    const {signal} = controller;
    setBusy('正在预览机制表…');
    setError('');
    setUpload(undefined);
    try {
      const inspection = await bioreApi(employee, signal).inspect(file);
      if (!signal.aborted) setUpload({file, inspection});
    } catch (reason) {
      if (!signal.aborted) setError(reason instanceof ReviewError ? reason.message : '预览中断，请检查网络后重新选择机制表。');
    } finally {
      if (!signal.aborted) { running.current = null; setBusy(''); }
    }
  }

  async function execute(action: Action, mapping?: Mapping) {
    if (running.current || (action !== 'recover' && (blocked || !verified))) return;
    const controller = new AbortController();
    const {signal} = controller;
    running.current = controller;
    setBusy('正在核对原单…');
    setError('');
    setPoll(false);
    let awaitingWrite = false;
    try {
      if (!navigator.locks?.request) throw new ReviewError('请使用支持多窗口任务保护的 Chrome 浏览器。');
      const api = bioreApi(employee, signal);
      await navigator.locks.request(ledgerKey(employee), {ifAvailable: true}, async lock => {
        signal.throwIfAborted();
        if (!lock) throw new ReviewError('其他窗口正在处理碧柔复查，请回到原窗口查看进度。');
        const data = await recover(api, employee, signal);
        signal.throwIfAborted();
        setHistory(data.history);
        setActive(data.active);
        setVerified(true);
        if (data.active) {
          setResult(undefined);
          setUpload(undefined);
        } else if (data.original) setResult(data.original);
        let row = data.active;
        let step: 'start' | 'resume' | 'cancel';
        if (action === 'recover' || (action === 'create' && row)) {
          if (!row) return;
          if (!data.canRead || blocked) {
            if (!data.canStart) {
              setVerified(false);
              setPoll(row.state === 'COLLECTING');
            }
            return;
          }
          step = 'resume';
        } else if (action === 'create') {
          if (!upload || !mapping) return;
          setBusy('正在保存机制原表和已确认的映射…');
          awaitingWrite = true;
          row = await prepare(api, employee, upload.file, mapping, signal);
          awaitingWrite = false;
          signal.throwIfAborted();
          setUpload(undefined);
          setResult(undefined);
          setActive(row);
          if (!prepared(row)) throw new ReviewError(uncertain);
          step = 'start';
        } else {
          if (!row || row.task_id !== active?.task_id || !data.canStart) throw new ReviewError(uncertain);
          step = action;
        }
        setBusy(step === 'cancel' ? '正在取消原单…' : '正在核对采集状态…');
        awaitingWrite = true;
        const done = await runReview(api, row, signal, step, (current, message, writing) => {
          awaitingWrite = writing;
          if (!signal.aborted) { setActive(current); setBusy(message); }
        });
        signal.throwIfAborted();
        if (!terminal(done)) throw new ReviewError(uncertain);
        setActive(undefined);
        setResult(done);
        setHistory(rows => [done, ...rows.filter(item => item.task_id !== done.task_id)]);
        window.dispatchEvent(new Event(platformTasksChanged));
      });
    } catch (reason) {
      if (!signal.aborted) {
        setError(reason instanceof ReviewError ? reason.message : uncertain);
        setVerified(reason instanceof MappingRejected);
        if (awaitingWrite && !(reason instanceof MappingRejected)) setPoll(true);
      }
    } finally {
      if (!signal.aborted) { running.current = null; setBusy(''); }
    }
  }

  return <section className="biore-review" aria-label="碧柔活动复查">
    <h3>碧柔活动复查</h3>
    <p>请在 Chrome 插件中授权两个后台，打开千牛「碧柔官方旗舰店」和 OMS「碧柔天猫官方旗舰店（新）」并登录。复查只读取活动数据，请保留两个标签页。</p>
    {blocked && <p role="alert">请选择立即执行，并取消勾选敏感操作。</p>}
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert">{error}</p>}
    {active && <div className="biore-card">
      <h4>原单 · {stateLabel(active)}</h4>
      <p>任务编号 {active.task_id}</p>
      {!busy && verified && prepared(active) ? <div className="biore-actions">
        <button className="dw-button" type="button" disabled={blocked} onClick={() => void execute('start')}>继续原单复查</button>
        <button className="dw-button" type="button" disabled={blocked} onClick={() => void execute('cancel')}>取消本次复查</button>
      </div> : <p>{poll ? '正在自动核对原单进度，采集开始后不可取消。' : '已保留原单，请勿重复提交。'}</p>}
    </div>}
    {!busy && !verified && <button className="dw-button" type="button" onClick={() => void execute('recover')}>重新核对原单</button>}
    {result && <BioreResultView key={result.task_id} row={result} canExecute/>}
    {verified && !active && <div className="biore-card">
      <label>活动机制表（.xlsx，最大 20 MiB）
        <input type="file" accept=".xlsx" disabled={blocked || !!busy} onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void inspect(file);
        }}/>
      </label>
      {upload && <><p>{upload.file.name}</p><BioreMappingForm disabled={blocked || !!busy}
        inspection={upload.inspection} onConfirm={mapping => void execute('create', mapping)}/></>}
    </div>}
    {history.some(terminal) && <details>
      <summary>历史复查报告</summary>
      <div className="biore-actions">{history.filter(terminal).map(row =>
        <button key={row.task_id} type="button" className="dw-button" aria-pressed={selected === row.task_id}
          onClick={() => select(row.task_id)}>{row.created_at && new Date(row.created_at).toLocaleString('zh-CN')} · {stateLabel(row)} · {row.task_id}</button>)}</div>
      {selected && <ReviewDetail key={selected} taskId={selected} employee={employee} canExecute/>}
    </details>}
  </section>;
}

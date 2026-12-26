import {useEffect, useRef, useState} from 'react';
import {platformTasksChanged} from '../../../api/platformTasks';
import type {WorkbenchLaunchContext} from '../../../workspace/appRegistry';
import {dailyApi, DailyError, ledger, message, uncertain, type Preview, type Run} from './api';
import {DailyResult, DailySummary} from './BioreDailyTaskDetailPanel';

export default function BioreDailyLaunchPanel(props: WorkbenchLaunchContext) {
  return <Launch key={props.employee} {...props}/>;
}

function Launch({employee, application, plannedTime, sensitive}: WorkbenchLaunchContext) {
  const [date, setDate] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [preview, setPreview] = useState<Preview>();
  const [row, setRow] = useState<Run>();
  const [busy, setBusy] = useState('');
  const [verified, setVerified] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const unresolved = useRef<string | null>(null);
  const pending = row?.state === 'PROCESSING' ? row : undefined;
  const blocked = !!plannedTime || sensitive || !application.actions.includes('file.upload');
  const storage = ledger(employee);

  function accept(task: Run | undefined, key: string | null) {
    if (localStorage.getItem(storage) !== key) throw new DailyError(uncertain);
    if (pending && task?.task_id !== pending.task_id) throw new DailyError(uncertain);
    if (task?.state === 'PROCESSING') {
      if (!task.idempotency_key || !task.fingerprint) throw new DailyError(uncertain);
      unresolved.current = task.idempotency_key;
      localStorage.setItem(storage, task.idempotency_key);
      setDate(task.report_date);
    } else if (task?.state === 'COMPLETED') {
      if (key) localStorage.removeItem(storage);
      unresolved.current = null;
      setFiles([]);
      setPreview(undefined);
      window.dispatchEvent(new Event(platformTasksChanged));
    } else if (key !== null) {
      throw new DailyError(uncertain);
    }
    setRow(task);
    setVerified(true);
  }

  async function process(action: 'lookup' | 'preview' | 'run') {
    if (active.current || (action !== 'lookup' && (blocked || !verified))) return;
    const controller = new AbortController();
    const {signal} = controller;
    active.current = controller;
    const api = dailyApi(employee, signal);
    setBusy(action === 'lookup' ? '正在核对原单…' : action === 'preview' ? '正在校验日表…' : '正在归档原表并制作日报…');
    setError('');
    try {
      if (action === 'preview') {
        setPreview(undefined);
        const result = await api.preview(date, files);
        if (pending && pending.fingerprint !== result.fingerprint) {
          throw new DailyError('与原单文件不一致，请按原文件名重新选择全部原表。');
        }
        if (!signal.aborted) setPreview(result);
        return;
      }
      if (!navigator.locks?.request) throw new DailyError('请使用支持多窗口任务保护的 Chrome 浏览器打开日报。');
      await navigator.locks.request(storage, {ifAvailable: true}, async lock => {
        signal.throwIfAborted();
        if (!lock) throw new DailyError('其他窗口正在制作日报，系统会继续核对原单。');
        const stored = localStorage.getItem(storage);
        if (stored && unresolved.current && stored !== unresolved.current) throw new DailyError(uncertain);
        const key = stored ?? unresolved.current;
        if (key !== null && !/^[A-Za-z0-9_-]{1,128}$/.test(key)) throw new DailyError(uncertain);
        unresolved.current = key;
        if (key && !stored) localStorage.setItem(storage, key);
        const original = await api.lookup(key);
        signal.throwIfAborted();
        if (action === 'lookup' || original?.state === 'COMPLETED' ||
            original?.task_id !== pending?.task_id || key !== (pending?.idempotency_key ?? null)) {
          accept(original, key);
          return;
        }
        if (!preview || (original && original.fingerprint !== preview.fingerprint)) throw new DailyError(uncertain);
        const requestKey = key ?? crypto.randomUUID();
        if (localStorage.getItem(storage) !== key) throw new DailyError(uncertain);
        localStorage.setItem(storage, requestKey);
        if (localStorage.getItem(storage) !== requestKey) throw new DailyError(uncertain);
        unresolved.current = requestKey;
        const task = await api.run(date, files, requestKey);
        signal.throwIfAborted();
        if (original && original.task_id !== task.task_id) throw new DailyError(uncertain);
        accept(task, requestKey);
      });
    } catch (reason) {
      if (!signal.aborted) {
        if (action !== 'preview') setVerified(false);
        setError(action === 'preview' && !(reason instanceof DailyError)
          ? '预览中断，请检查网络后再试。' : message(reason));
      }
    } finally {
      if (!signal.aborted) { active.current = null; setBusy(''); }
    }
  }

  useEffect(() => {
    void process('lookup');
    return () => { active.current?.abort(); active.current = null; };
  }, [employee]);

  useEffect(() => {
    if (busy || (verified && !pending)) return;
    const timer = window.setTimeout(() => void process('lookup'), 10000);
    return () => window.clearTimeout(timer);
  }, [busy, pending, verified]);

  return <section className="biore-daily" aria-label="碧柔单日报">
    <h3>碧柔单日报</h3>
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert">{error}</p>}
    {row?.state === 'COMPLETED' && <DailyResult key={row.task_id} row={row}
      canDownload={application.actions.includes('file.download')}/>}
    {pending && <p>原单 {pending.task_id} 尚未完成。系统会自动核对进度，如需继续制作，请选择原文件
      {pending.originals?.map(item => item.name).join('、')}。</p>}
    {blocked && <p role="alert">请使用立即执行、取消勾选敏感操作，并确认拥有文件上传权限。</p>}
    {verified && !blocked && <>
      <p>上传包含日期、访客数和订单金额的店铺日表。可同时选择商品明细、子订单、主订单和商品映射模板。预览不会归档。</p>
      <label>报告日期<input type="date" disabled={!!busy || !!pending} value={date}
        onChange={event => { setDate(event.target.value); setPreview(undefined); }}/></label>
      <label>日报原表（最多 5 份 .xlsx，每份不超过 20 MiB）
        <input type="file" multiple accept=".xlsx" disabled={!!busy} key={row?.task_id ?? 'new'}
          onChange={event => { setFiles(Array.from(event.target.files ?? [])); setPreview(undefined); }}/>
      </label>
      <div className="biore-daily-actions">
        <button type="button" className="dw-button" disabled={!date || !files.length || !!busy}
          onClick={() => void process('preview')}>预览日报</button>
      </div>
      {preview && <>
        <h4>{preview.report_date} · 预览</h4>
        <DailySummary summary={preview.summary}/>
        <ul>{preview.sources.map(source => <li key={source.name}>{source.name} · {source.rows} 行</li>)}</ul>
        {preview.exceptions.length > 0 && <div role="status">请核对以下异常（最多展示 10 项）
          <ul>{preview.exceptions.map((issue, index) => <li key={index}>{issue.message}</li>)}</ul>
        </div>}
        <div className="biore-daily-actions"><button className="dw-button" type="button" disabled={!!busy}
          onClick={() => void process('run')}>{pending ? '继续制作原单' : '生成并归档日报'}</button></div>
      </>}
    </>}
  </section>;
}

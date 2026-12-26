import {useEffect, useRef, useState} from 'react';
import type {WorkbenchLaunchContext} from '../../workspace/appRegistry';
import {expired, InvalidInput, kinds, labels, latestWeek, unknown, weeklyApi, WeeklyError, weekOf,
  type Kind, type Page, type Task, type Week} from './api';
import {collect} from './collect';

type Props = {brand: string; employee: string; taskId?: string; blocked?: string};
type Pending = Week & {key: string; id?: string; submitting?: boolean};
type Api = ReturnType<typeof weeklyApi>;

function period(week: Week) { return week.week_start + ' 至 ' + week.week_end; }

export function WeeklyPanel({brand, employee, taskId, blocked}: Props) {
  const [latest] = useState(latestWeek);
  const [week, setWeek] = useState(latest);
  const [page, setPage] = useState<Page>();
  const [task, setTask] = useState<Task>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const [files, setFiles] = useState<Partial<Record<Kind, File>>>({});
  const active = useRef<AbortController | null>(null);
  const storageKey = JSON.stringify(['tory-burch-weekly', employee, brand]);

  function pending(): Pending | null {
    const raw = localStorage.getItem(storageKey);
    if (raw === null) return null;
    const value = JSON.parse(raw);
    if (typeof value?.key !== 'string' || !/^[a-f0-9-]{32,36}$/.test(value.key) ||
        (value.id !== undefined && !/^[a-f0-9]{32}$/.test(value.id)) ||
        !value.week_start || !value.week_end) throw new WeeklyError(unknown);
    return value;
  }

  function remember(value: Pending) {
    localStorage.setItem(storageKey, JSON.stringify(value));
  }

  async function run(message: string, work: (api: Api, signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(message);
    setError('');
    try {
      await work(weeklyApi(brand, employee, controller.signal), controller.signal);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof WeeklyError ? reason.message : unknown);
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy('');
      }
    }
  }

  function show(row: Task) {
    const prior = pending();
    if (prior && (prior.id === row.task_id || !prior.id && !taskId)) {
      if (period(prior) !== period(row)) throw new WeeklyError(unknown);
      if (row.state === 'COMPLETED' || row.retention_state === 'DETAIL_PRUNED') localStorage.removeItem(storageKey);
      else remember({...prior, id: row.task_id});
    }
    setTask(row);
    setPage(current => current && ({...current, items: [
      row, ...current.items.filter(item => item.task_id !== row.task_id),
    ]}));
    setUncertain(Boolean(prior?.submitting && prior.id === row.task_id &&
      row.state === 'PREPARED' && !row.in_progress));
  }

  function check() {
    void run('正在核对原单…', async (api, signal) => {
      setUncertain(true);
      await api.config();
      const prior = pending();
      let id = taskId ?? prior?.id ?? task?.task_id;
      if (!taskId && prior && !prior.id) {
        const matches = await api.list('0', prior.key);
        if (matches.items.length !== 1 || matches.next_cursor || period(matches.items[0]) !== period(prior))
          throw new WeeklyError(unknown);
        id = matches.items[0].task_id;
      }
      if (!taskId) {
        const history = await api.list();
        if (signal.aborted) return;
        setPage(history);
        id ??= history.items.find(row => row.state === 'PREPARED' && !row.retention_state)?.task_id;
      }
      if (!id) { setUncertain(false); return; }
      const row = await api.get(id);
      if (!signal.aborted) show(row);
    });
  }

  useEffect(() => {
    check();
    return () => { active.current?.abort(); active.current = null; };
  }, [storageKey, taskId]);

  function create() {
    void run('正在创建周报…', async (api, signal) => {
      setUncertain(true);
      if (pending()) throw new WeeklyError(unknown);
      const key = crypto.randomUUID();
      remember({...week, key});
      try {
        const row = await api.create(week, key);
        if (!signal.aborted) show(row);
      } catch (reason) {
        if (reason instanceof InvalidInput && pending()?.key === key) {
          localStorage.removeItem(storageKey);
          setUncertain(false);
        }
        throw reason;
      }
    });
  }

  function submit(row: Task, method: 'manual' | 'plugin' | 'resume') {
    void run(method === 'plugin' ? '正在只读采集两份明细…' : '正在核对明细并生成周报…', async (api, signal) => {
      let data: object = {};
      if (method === 'manual') {
        const form = new FormData();
        for (const kind of kinds) {
          const file = files[kind];
          if (!file || !/\.(xlsx|json)$/i.test(file.name) || !file.size || file.size > 10 * 1024 ** 2)
            throw new WeeklyError('请选择两份非空的 .xlsx 或 JSON 明细，每份不超过 10 MiB。');
          form.set(kind, file);
        }
        data = form;
      } else if (method === 'plugin') {
        data = await collect(row, signal);
      }
      if (signal.aborted) return;
      const prior = pending();
      if (prior && prior.id !== row.task_id) throw new WeeklyError('请先核对上一份未完成的周报。');
      const record = {key: prior?.key ?? row.task_id, id: row.task_id,
        week_start: row.week_start, week_end: row.week_end};
      remember({...record, submitting: true});
      setUncertain(true);
      try {
        const completed = await api.submit(row, data);
        if (signal.aborted) return;
        show(completed);
        setFiles({});
      } catch (reason) {
        if (reason instanceof InvalidInput && pending()?.id === row.task_id) {
          remember(record);
          setUncertain(false);
        }
        throw reason;
      }
    });
  }

  const pruned = task?.retention_state === 'DETAIL_PRUNED';
  const prepared = task?.state === 'PREPARED' && !pruned;
  const unfinished = page?.items.find(item => item.state === 'PREPARED' && !item.retention_state);
  const disabled = Boolean(busy || blocked || uncertain);
  return <section className="tb-weekly" aria-label="单周渠道周报">
    <h3>单周渠道周报</h3>
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert">{error}</p>}
    {blocked && <p>{blocked}</p>}
    {uncertain && !busy && <div>
      <p>原单结果待确认。请先核对，暂勿重新提交。</p>
      <button className="dw-button" onClick={check}>核对原单</button>
    </div>}
    {!taskId && unfinished && !prepared && !uncertain && <button className="dw-button" disabled={!!busy}
      onClick={() => void run('正在读取原单…', async (api, signal) => {
        const row = await api.get(unfinished.task_id);
        if (!signal.aborted) show(row);
      })}>继续 {period(unfinished)} 的周报</button>}
    {!taskId && page && !unfinished && !prepared && !uncertain && <div className="tb-weekly-row">
      <label>选择周内任一天<input type="date" max={latest.week_end} min="1900-01-07"
        value={week.week_start} disabled={disabled}
        onChange={e => { if (e.target.value && e.target.validity.valid) setWeek(weekOf(e.target.value)); }}/></label>
      <span>{period(week)}（周日到周六）</span>
      <button className="dw-button primary" disabled={disabled} onClick={create}>创建单周周报</button>
    </div>}
    {task && <div className="tb-weekly-task" key={task.task_id}>
      <strong>{period(task)} · {pruned ? '已归档' : prepared ? '待提交明细' : '已完成'}</strong>
      {task.counts && <p>二级渠道 {task.counts.uv} 行 · 引流渠道 {task.counts.paid} 行</p>}
      {pruned ? <p>{expired}</p> : prepared ? <>
        {task.can_resume ? <button className="dw-button primary" disabled={disabled}
          onClick={() => submit(task, 'resume')}>核对归档并继续原单</button> : <>
          <p>{task.in_progress ? '请使用首次提交的原始明细继续。' :
            '在同一浏览器打开有数「ToryBurch线上精品店」渠道报表，在插件选项中授权有数。'}</p>
          <button className="dw-button" disabled={disabled} onClick={() => submit(task, 'plugin')}>从有数只读采集并生成</button>
          <p>或上传同一周的两份明细。支持单工作表 .xlsx 或 JSON 行数组，每份不超过 10 MiB。</p>
          {kinds.map(kind => <label key={kind}>{labels[kind]}<input type="file" accept=".xlsx,.json"
            disabled={disabled} onChange={e => setFiles({...files, [kind]: e.target.files?.[0]})}/></label>)}
          <button className="dw-button primary" disabled={disabled || !files.uv || !files.paid}
            onClick={() => submit(task, 'manual')}>上传并生成两份 Excel</button>
        </>}
      </> : <>
        <p>文件保留 180 天。下载后可在 Excel 中刷新透视表。</p>
        <div className="tb-weekly-row">{kinds.map(kind => <button key={kind} className="dw-button" disabled={!!busy}
          onClick={() => void run('正在校验文件…', api => api.download(task, kind))}>下载{labels[kind]}</button>)}</div>
      </>}
    </div>}
    {page && page.items.length > 0 && <details>
      <summary>我的周报记录</summary>
      {page.items.map(row => <div className="tb-weekly-row" key={row.task_id}>
        <span>{period(row)} · {row.retention_state ? '已过保留期' : row.state === 'COMPLETED' ? '已完成' : '待提交'}</span>
        <button className="dw-button" disabled={!!busy || uncertain || (row.state === 'PREPARED' && row.task_id !== unfinished?.task_id)}
          onClick={() => void run('正在读取周报…', async (api, signal) => {
            const detail = await api.get(row.task_id);
            if (!signal.aborted) { show(detail); setFiles({}); }
          })}>{row.state === 'PREPARED' && !row.retention_state ? '继续原单' : '查看周报'}</button>
      </div>)}
      {page.next_cursor && <button className="dw-button" disabled={!!busy} onClick={() =>
        void run('正在读取历史…', async api => {
          const next = await api.list(page.next_cursor!);
          setPage({...next, items: [...page.items, ...next.items]});
        })}>更多周报</button>}
    </details>}
  </section>;
}

export default function ToryBurchLaunchPanel(props: WorkbenchLaunchContext) {
  const blocked = props.sensitive || props.plannedTime || props.templateId
    ? '周报仅支持立即执行，请取消排期、模板和敏感操作。' : undefined;
  return <WeeklyPanel key={JSON.stringify([props.employee, props.brandId])} employee={props.employee}
    brand={props.brandId} blocked={blocked}/>;
}

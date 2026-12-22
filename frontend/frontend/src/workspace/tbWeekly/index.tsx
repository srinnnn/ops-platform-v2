import {useLayoutEffect, useRef, useState} from 'react';
import {ApiError} from '../../api/core';
import {advance} from './collect';
import {checkRun, completed, denied, firstSunday, history, readRun, request, valid, weekEnd, type Run, type Scope} from './api';
import {HistoryItem} from './HistoryItem';
import {Rules} from './Rules';
import './weekly.css';

export type {Run} from './api';
type Props = Scope & {actions: string[]; suspended?: boolean};
type Pending = {key: string; start: string};

export default function WeeklyPanel(props: Props) {
  const {brand, employee, actions} = props;
  if (!brand || !employee || !actions.includes('view')) return <p role="alert">当前账号无法查看这家店铺的渠道周报。</p>;
  return <Weekly key={JSON.stringify([brand, employee, [...actions].sort()])} {...props}/>;
}

function Weekly({brand, employee, actions, suspended = false}: Props) {
  const scope = {brand, employee};
  const canStart = ['execute', 'file.upload', 'dictionary.read'].every(action => actions.includes(action));
  const storage = 'tb-weekly:' + JSON.stringify([brand, employee]);
  const [attempt, reload] = useState(0);
  const [items, setItems] = useState<Run[]>();
  const [latest, setLatest] = useState('');
  const [start, select] = useState('');
  const [pending, setPending] = useState<Pending>();
  const [missing, setMissing] = useState(false);
  const [progress, showProgress] = useState('');
  const [waiting, setWaiting] = useState('');
  function setProgress(label:string, pendingAction = '') {
    showProgress(label);
    setWaiting(pendingAction);
  }
  const [current, setCurrent] = useState('');
  const [error, setError] = useState('');
  const [revoked, setRevoked] = useState(false);
  const active = useRef<AbortController | null>(null);
  const interrupted = useRef<Run | Pending | null>(null);

  function onDenied() {
    active.current?.abort();
    interrupted.current = null;
    setRevoked(true);
  }

  function update(run: Run) {
    setItems(previous => {
      if (!previous?.some(row => row.task_id === run.task_id)) return [run, ...previous ?? []].slice(0, 20);
      return previous.map(row => row.task_id === run.task_id ? run : row);
    });
  }

  async function lookup(intent: Pending, signal: AbortSignal) {
    const list = await history({brand, employee}, signal, intent.key);
    signal.throwIfAborted();
    if (!list.items.length) {
      setMissing(true);
      return;
    }
    valid(list.items.length === 1 && list.items[0].start === intent.start);
    return list.items[0];
  }

  function clearPending() {
    sessionStorage.removeItem(storage);
    setPending(undefined);
    setMissing(false);
  }

  useLayoutEffect(() => {
    if (suspended || revoked) return;
    const controller = new AbortController();
    const {signal} = controller;
    active.current = controller;
    async function load() {
      try {
        const ongoing = interrupted.current;
        if (ongoing && 'task_id' in ongoing) {
          active.current = null;
          await generate(ongoing);
          return;
        }
        setProgress('正在核对周报记录…');
        const list = await history({brand, employee}, signal);
        if (signal.aborted) return;
        const stored = sessionStorage.getItem(storage);
        const intent: Pending | null = stored ? JSON.parse(stored) : null;
        if (intent) valid(weekEnd(intent.start) && intent.start <= list.latest_start && /^[a-f\d-]{36}$/i.test(intent.key));
        setItems(list.items);
        setLatest(list.latest_start);
        select(previous => intent?.start ?? (previous || list.latest_start));
        if (intent) {
          setPending(intent);
          setProgress('正在核实上次提交的周报…');
          const run = await lookup(intent, signal);
          if (signal.aborted || !run) return;
          update(run);
          clearPending();
          if (ongoing?.key === intent.key) {
            active.current = null;
            await generate(run);
          }
        }
      } catch (e) {
        if (signal.aborted) return;
        if (denied(e)) onDenied();
        else setError('暂时无法读取周报，请检查网络后重新读取。');
      } finally {
        if (!signal.aborted && active.current === controller) {
          interrupted.current = null;
          setProgress('');
          active.current = null;
        }
      }
    }
    void load();
    return () => { controller.abort(); active.current?.abort(); active.current = null; };
  }, [brand, employee, attempt, suspended, revoked]);

  async function generate(original?: Run) {
    if (active.current || !canStart || suspended || revoked) return;
    const controller = new AbortController();
    const {signal} = controller;
    active.current = controller;
    setError('');
    setCurrent(original?.task_id ?? '');
    let run: Run | undefined;
    try {
      if (original) {
        interrupted.current = original;
        select(original.start);
        setProgress('正在核对原任务的进度…');
        run = await readRun(scope, original, signal);
      } else {
        valid(weekEnd(start) && start <= latest);
        const intent = pending ?? {start, key: crypto.randomUUID()};
        interrupted.current = intent;
        if (pending) {
          valid(intent.start === start);
          setProgress('正在核实原任务…');
          run = await lookup(intent, signal);
          if (signal.aborted || !run && !missing) return;
        } else {
          sessionStorage.setItem(storage, JSON.stringify(intent));
          setPending(intent);
        }
        if (!run) {
          setMissing(false);
          setProgress('正在提交周报任务…');
          try {
            run = checkRun(await request<Run>(brand, '', signal, {start:intent.start}, intent.key), scope, {start:intent.start});
          } catch (e) {
            if (signal.aborted) return;
            if (e instanceof ApiError && [400,401,403,404,409,422].includes(e.status)) {
              clearPending();
              if (denied(e)) throw e;
              setError(e.status === 409 ? '未能创建周报，请核对有数字典与本周报表。' : '未能创建周报，请核对所选周后再提交。');
              return;
            }
            setProgress('提交结果待确认，正在核实原任务…');
            run = await lookup(intent, signal);
            if (!run) return;
          }
        }
      }
      if (signal.aborted) return;
      interrupted.current = run;
      update(run);
      clearPending();
      if (run.state === 'COMPLETED' || original?.state === 'COMPLETED') return;
      setCurrent(run.task_id);
      setProgress('已接收，正在连接工作站插件…');
      const result = await advance(run, signal, (label, action) => { if (!signal.aborted) setProgress(label, action); });
      if (!signal.aborted) update(checkRun(result, scope, run));
    } catch (cause) {
      if (signal.aborted) return;
      if (denied(cause)) { onDenied(); return; }
      if (run) {
        setProgress('正在核实原任务的最新进度…');
        try {
          const latestRun = await readRun(scope, run, signal);
          if (signal.aborted) return;
          update(latestRun);
          if (latestRun.state === 'COMPLETED') return;
          const message = cause instanceof Error && !(cause instanceof ApiError) && /[\u4e00-\u9fff]/.test(cause.message)
            ? cause.message : '本周周报尚未生成，请检查网络和插件连接后继续。';
          setError(message);
          return;
        } catch (e) {
          if (signal.aborted) return;
          if (denied(e)) { onDenied(); return; }
        }
      }
      setError('结果待确认，请先核实原任务。');
    } finally {
      if (!signal.aborted) {
        interrupted.current = null;
        active.current = null;
        setProgress('');
        setCurrent('');
      }
    }
  }

  if (revoked) return <p role="alert">登录或权限已变更，请重新进入应用核对访问权限。</p>;
  if (!items) return error
    ? <p role="alert">{error} <button type="button" className="dw-button" onClick={() => { setError(''); reload(n => n + 1); }}>重新读取</button></p>
    : <p role="status">正在读取周报记录…</p>;

  const end = weekEnd(start);
  const issue = start && start < firstSunday ? '请选择 1900 年 1 月 7 日或之后的周日。' :
    !end ? '请选择一个周日作为起始日。' : start > latest ? '这一周尚未结束，请选择已结束的整周。' : '';
  const resume = items.find(run => run.start === start && !completed(run));
  const sample = items.find(run => run.start === start && completed(run));
  const busy = suspended || !!progress;
  return <section className="tb-weekly" aria-label="ToryBurch 渠道周报">
    <h3>ToryBurch 渠道周报</h3>
    {canStart ? <>
      <p className="tb-note">工作站插件从腾讯有数读取「ToryBurch线上精品店」的明细，生成 UV 和 PAID 两份表。</p>
      <div className="tb-range">
        <label>起始周日（北京时间）
          <input type="date" min={firstSunday} max={latest} step={7} value={start} required
            disabled={busy || !!pending} aria-invalid={!!issue} aria-describedby="tb-week-end"
            onChange={e => { select(e.target.value); setError(''); }}/>
        </label>
        <span id="tb-week-end">{issue ? <span role="alert">{issue}</span> : '至 ' + end + '（周六）'}</span>
        <button type="button" className="dw-button tb-primary" disabled={busy || !!issue}
          onClick={() => void generate(pending ? undefined : resume)}>
          {busy ? waiting || '处理中…' : pending || resume?.state === 'COMPLETED' ? '核实原任务' :
            resume ? '继续生成' : sample ? '重新生成周报' : '生成周报'}
        </button>
      </div>
      {progress ? <p role="status">{progress}</p> : pending
        ? <p role="alert">{missing ? '暂未查到原任务。点击“核实原任务”后，若仍无记录，将继续提交原来选定的一周。' :
            '提交结果待确认，请核实原任务，暂勿重复提交。'}</p>
        : error && <p role="alert">{error}</p>}
    </> : <p className="tb-note">当前账号只能查看已有周报，生成周报需要执行、上传和读取字典权限。</p>}

    <section className="tb-history" aria-label="我的周报">
      <h4>我的周报</h4>
      {items.length === 20 && <p className="tb-note">仅显示最近 20 条周报记录。</p>}
      {!items.length ? <p className="tb-note">还没有周报记录。</p> : <ul>{items.map(run =>
        <HistoryItem key={run.task_id} run={run} scope={scope} onDenied={onDenied} update={update} suspended={suspended}
          collecting={current === run.task_id} waiting={waiting} canDownload={actions.includes('file.download')}
          resume={canStart && !pending && !busy && run !== resume && run.state !== 'COMPLETED'
            ? () => void generate(run) : undefined}/>
      )}</ul>}
    </section>
    {canStart && actions.includes('edit') && <Rules brand={brand} sample={sample} onDenied={onDenied} suspended={suspended}/>}
  </section>;
}

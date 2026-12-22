import {useLayoutEffect, useRef, useState} from 'react';
import {completed, denied, download, kinds, readRun, time, type Kind, type Run, type Scope} from './api';

type Props = {
  run: Run;
  scope: Scope;
  update: (run: Run) => void;
  onDenied: () => void;
  canDownload: boolean;
  collecting: boolean;
  waiting: string;
  suspended: boolean;
  resume?: () => void;
};

export function HistoryItem({run, scope, canDownload, collecting, waiting, suspended, resume, onDenied, update}: Props) {
  const active = useRef<AbortController | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState('');
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  useLayoutEffect(() => () => active.current?.abort(), []);
  useLayoutEffect(() => {
    if (!collecting && !suspended) return;
    active.current?.abort();
    active.current = null;
    setBusy('');
    setError('');
  }, [collecting, suspended]);
  const done = completed(run);
  const status = done ? '已完成' : collecting ? waiting || '处理中' : run.state === 'COMPLETED'
    ? '结果待确认' : run.state === 'READY' ? '待生成' : run.received.length === 1 ? '已收到 1 张明细' : '待采集';

  async function inspect(kind?: Kind) {
    if (active.current || collecting || suspended) return;
    if (!kind && expanded) { setExpanded(false); return; }
    const controller = new AbortController();
    const {signal} = controller;
    active.current = controller;
    setError('');
    setFeedback('');
    setBusy(kind ? '正在获取 ' + kind.toUpperCase() + ' 表…' : '正在核实原任务…');
    try {
      if (kind && canDownload && done) {
        await download(run, kind, signal);
        if (!signal.aborted) setFeedback('已请求下载 ' + kind.toUpperCase() + ' 表，请在浏览器下载记录中查看。');
      } else {
        const result = await readRun(scope, run, signal);
        if (signal.aborted) return;
        update(result);
        setExpanded(true);
      }
    } catch (e) {
      if (signal.aborted) return;
      if (denied(e)) { onDenied(); return; }
      setError(kind ? '未能取得文件，请检查网络后重新下载。' : '暂时无法核实原任务，请稍后再查看。');
    } finally {
      if (!signal.aborted) { active.current = null; setBusy(''); }
    }
  }

  return <li>
    <div className="tb-line">
      <strong>{run.start} 至 {run.end}</strong>
      <span className="dw-task-state" data-tone={done ? 'green' : collecting ? 'blue' : 'amber'}>{status}</span>
    </div>
    <div className="tb-line">
      <span className="tb-note">创建于 {time(run.created_at)} · 规则第 {run.rule_version} 版</span>
      <div className="tb-actions">
        <button type="button" className="tb-link" disabled={!!busy || collecting}
          aria-expanded={expanded} onClick={() => void inspect()}>{expanded ? '收起原任务' : '查看原任务'}</button>
        {resume && <button type="button" className="dw-button" disabled={!!busy} onClick={resume}>继续生成</button>}
        {done && (canDownload ? kinds.map(kind =>
          <button key={kind} className="dw-button" type="button" disabled={!!busy} onClick={() => void inspect(kind)}>
            下载 {kind.toUpperCase()}
          </button>) : <span className="tb-note">没有下载权限</span>)}
      </div>
    </div>
    {!done && run.state === 'COMPLETED' && <p role="alert">两张明细尚未核实完整，请查看原任务。</p>}
    {(busy || feedback) && <p role="status">{busy || feedback}</p>}
    {error && <p role="alert">{error}</p>}
    {expanded && <div className="tb-original">
      <p>{run.project} · 腾讯有数</p>
      {kinds.map(kind => <p key={kind}>{kind === 'uv' ? '二级渠道明细表' : '引流渠道明细表'} · {
        run.received.includes(kind) ? run.counts[kind] === undefined ? '行数待核实' : run.counts[kind].toLocaleString('zh-CN') + ' 行' : '尚未收到'
      }</p>)}
      <p className="tb-note">任务编号 {run.task_id}</p>
    </div>}
  </li>;
}

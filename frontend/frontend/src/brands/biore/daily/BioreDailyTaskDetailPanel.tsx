import {useEffect, useRef, useState} from 'react';
import {useAuth} from '../../../auth/AuthProvider.jsx';
import type {WorkbenchDetailContext} from '../../../workspace/appRegistry';
import {dailyApi, expired, message, type Artifact, type Run, type Summary} from './api';

export function DailySummary({summary}: {summary: Summary}) {
  return <dl className="biore-daily-metrics">
    <div><dt>支付金额（元）</dt><dd>{summary.order_amount}</dd></div>
    <div><dt>访客数</dt><dd>{summary.visitors.toLocaleString('zh-CN')}</dd></div>
    <div><dt>原表</dt><dd>{summary.file_count} 份</dd></div>
    <div><dt>待核对</dt><dd>{summary.exception_count} 项</dd></div>
  </dl>;
}

export function DailyResult({row, canDownload}: {row: Run; canDownload: boolean}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  async function download(file: Artifact) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    try {
      await dailyApi(row.employee_id, controller.signal).download(row, file);
    } catch (reason) {
      if (!controller.signal.aborted) setError(message(reason));
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const pruned = row.retention_state === 'DETAIL_PRUNED' || error === expired;
  return <section className="biore-daily" aria-label="日报结果">
    <h4>{row.report_date} · {row.state === 'COMPLETED' ? '日报已生成' : '正在制作日报'}</h4>
    <p>任务编号 {row.task_id}</p>
    {row.summary && <DailySummary summary={row.summary}/>}
    {pruned ? <p role="status">{expired}</p> : row.state === 'COMPLETED' ? <>
      <p>原表、日报和制作明细保留 180 天，摘要永久保留。</p>
      {canDownload ? <div className="biore-daily-actions">
        {row.files?.map(file => <button className="dw-button" type="button" key={file.file_id}
          disabled={busy} onClick={() => void download(file)}>
          {file.kind === 'original' ? '原表' : '下载'} · {file.name}
        </button>)}
      </div> : <p>需要文件下载权限，请联系管理员。</p>}
      {busy && <p role="status">正在核验下载文件…</p>}
      {error && <p role="alert">{error}</p>}
    </> : <p>请在日报工作台查看原单进度，勿重复创建。</p>}
  </section>;
}

export default function BioreDailyTaskDetailPanel({row, application}: WorkbenchDetailContext) {
  const {user} = useAuth();
  const employee = user?.employee_id ?? '';
  const [task, setTask] = useState<Run>();
  const [error, setError] = useState('');
  useEffect(() => {
    const {task_id} = row;
    const controller = new AbortController();
    const {signal} = controller;
    setError('');
    dailyApi(employee, signal).detail(task_id).then(result => {
      if (!signal.aborted) setTask(result);
    }).catch(() => {
      if (!signal.aborted) setError('无法读取日报，请核对账号和查看权限后重新打开原单。');
    });
    return () => controller.abort();
  }, [row.task_id, employee]);
  if (error) return <p role="alert">{error}</p>;
  if (!task || task.task_id !== row.task_id || task.employee_id !== employee) return <p role="status">正在读取日报…</p>;
  return <DailyResult key={task.task_id} row={task} canDownload={application.actions.includes('file.download')}/>;
}

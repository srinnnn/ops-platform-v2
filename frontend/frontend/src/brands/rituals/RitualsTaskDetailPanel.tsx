import {useEffect, useRef, useState} from 'react';
import {useAuth} from '../../auth/AuthProvider.jsx';
import type {WorkbenchDetailContext} from '../../workspace/appRegistry';
import {RetentionExpiredError, RitualsReviewError, ritualsReviewApi, selectRitualsResult} from './api';
import {describePauseMessage, retrySeconds} from './collector';
import RitualsResultView from './RitualsResultView';
import type {ArchivedFile, RitualsTask, Scope} from './types';

const states: Record<string, string> = {
  PREPARED: '标准已冻结', COLLECTING: '采集中', PAUSED: '已暂停', COMPLETED: '核验完成',
  INCOMPLETE: '核验未完成', CANCELLED: '已取消', FAILED: '核验失败', QUEUED: '排队中',
  RUNNING: '执行中', EXPIRED: '已过期', WAITING_FOR_USER: '等待处理',
};

export function taskLabel(task: RitualsTask) {
  return (task.batch_id || task.task_id) + ' · ' + (Object.hasOwn(states, task.state) ? states[task.state] : '待核实');
}

export function usePauseCountdown(task?: RitualsTask) {
  const [, tick] = useState(0);
  const waiting = task?.state === 'PAUSED' && retrySeconds(task.collection_state) > 0;
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => tick(n => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [waiting]);
  return waiting;
}

export function RitualsTaskRecord({task, scope}: {task: RitualsTask; scope: Scope}) {
  const [error, setError] = useState('');
  const [expired, setExpired] = useState<string[]>([]);
  const [downloading, setDownloading] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function download(file: ArchivedFile) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setDownloading(file.file_id);
    setError('');
    try {
      const bytes = await ritualsReviewApi(scope, controller.signal).downloadArchivedFile(file);
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(new Blob([bytes], {type: 'application/octet-stream'}));
      try {
        const link = document.createElement('a');
        link.download = file.name;
        link.href = url;
        link.click();
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 0);
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof RetentionExpiredError) setExpired(ids => [...ids, file.file_id]);
      else setError(failure instanceof RitualsReviewError ? failure.message : '未能保存，请核对浏览器的下载设置。');
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setDownloading('');
    }
  }

  const pruned = task.retention_state === 'DETAIL_PRUNED';
  const result = selectRitualsResult(task, pruned);
  const archive = task.file_archive;
  const files = [...(archive?.inputs?.files ?? []), ...(archive?.output?.files ?? [])];
  return <section className="rituals-stack">
    <h4>{taskLabel(task)}</h4>
    <p className="rituals-muted">任务编号 {task.task_id}</p>
    {task.state === 'PAUSED' && task.collection_state && <p role="status">{describePauseMessage(task.collection_state)}</p>}
    {result && <RitualsResultView result={result}/>}
    {pruned ? <p role="status">原件和报告已过 180 天保留期，核验结论摘要永久保留。</p> :
      files.length > 0 && <section className="rituals-stack" aria-label="归档文件">
        <h4>原件与报告 · 保留 180 天</h4>
        {files.map(file => expired.includes(file.file_id)
          ? <p key={file.file_id} role="status">{file.name} 已过 180 天保留期，核验结论摘要仍可查看。</p>
          : <button key={file.file_id} type="button" className="dw-button"
          disabled={!!downloading} onClick={() => download(file)}>
          {downloading === file.file_id ? '正在校验' : '下载'} {file.name}
          {file.name.endsWith('.zip') && '（HTML / CSV 报告）'}
        </button>)}
        {error && <p role="alert">{error}</p>}
      </section>}
  </section>;
}

export function RitualsRecordById({scope: {brandId, employee}, taskId}: {scope: Scope; taskId: string}) {
  const [task, setTask] = useState<RitualsTask>();
  const [error, setError] = useState('');
  usePauseCountdown(task);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setTask(undefined);
    ritualsReviewApi({brandId, employee}, controller.signal).getTask(taskId).then(value => {
      if (!controller.signal.aborted) setTask(value);
    }).catch(() => {
      if (!controller.signal.aborted) setError('无法读取原单，请核对查看权限和网络后重新打开。');
    });
    return () => controller.abort();
  }, [brandId, employee, taskId]);
  if (error) return <p role="alert">{error}</p>;
  if (!task || task.task_id !== taskId || task.employee_id !== employee) return <p role="status">正在读取核价原单…</p>;
  return <RitualsTaskRecord key={taskId} task={task} scope={{brandId, employee}}/>;
}

export default function RitualsTaskDetailPanel({row, application}: WorkbenchDetailContext) {
  const {user} = useAuth();
  if (!user?.employee_id || !application.actions.includes('view')) return <p role="alert">当前账号无权查看此任务。</p>;
  return <div className="rituals-review">
    <RitualsRecordById scope={{employee: user.employee_id, brandId: row.brand_id}} taskId={row.task_id}/>
  </div>;
}

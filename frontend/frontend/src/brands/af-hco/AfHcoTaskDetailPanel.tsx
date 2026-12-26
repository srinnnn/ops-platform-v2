import {useEffect, useState} from 'react';
import type {WorkbenchDetailContext} from '../../workspace/appRegistry';
import {dispatchLabel, taskTitle} from '../../api/platformTasks';
import {check, explain, RetentionExpired, reviewApi, type ReviewApi} from './api';
import {retentionNotice, scopeFor} from './constants';
import ReviewResult from './ReviewResult';
import type {Result, Task} from './types';

export function selectTaskResult(task: Task, pruned: boolean) {
  if (pruned) return task.summary;
  const {result, review_result, summary} = task;
  if (review_result && !result?.sheets && !result?.review && !result?.products) return review_result;
  return result || review_result || summary;
}

const completed = new Set(['COMPLETED', 'EXECUTION_COMPLETED']);
const unsuccessful = new Set(['CANCELLED', 'FAILED']);

export function isTaskDetailComplete(rowState: string, task: Task, result: Result, pruned: boolean) {
  if (pruned || result.complete === false || task.result?.complete === false ||
    unsuccessful.has(rowState) || unsuccessful.has(task.state)) return false;
  const job = task.browser_job;
  if (job && (job.status !== 'COMPLETED' || job.read !== job.total)) return false;
  if (completed.has(task.state)) return true;
  if (task.execution_contract !== 'af-hco-review-v1' || !completed.has(rowState)) return false;
  return job ? job.total > 0 : task.state === 'ARCHIVE_PENDING' && result.complete === true;
}

export default function AfHcoTaskDetailPanel({row, application}: WorkbenchDetailContext) {
  const [record, setRecord] = useState<{api: ReviewApi; task: Task}>();
  const [error, setError] = useState('');
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const {brand_id, task_id, execution_id} = row;
  useEffect(() => {
    const controller = new AbortController();
    const api = reviewApi(scopeFor(brand_id), controller.signal);
    setRecord(undefined);
    setExpired(false);
    setError('');
    api.task(task_id).then(task => {
      check(!task.execution_id || task.execution_id === execution_id);
      if (!controller.signal.aborted) setRecord({api, task});
    }).catch(reason => {
      if (!controller.signal.aborted) setError(explain(reason));
    });
    return () => controller.abort();
  }, [brand_id, task_id, execution_id]);

  if (!record) return error ? <p role="alert">{error}</p> : <p role="status">正在读取原任务…</p>;
  const {task, api} = record;
  const pruned = expired || task.retention_state === 'DETAIL_PRUNED';
  const result = selectTaskResult(task, pruned);
  const canDownload = application.actions.includes('file.download');
  async function download() {
    setBusy(true);
    setError('');
    try { await api.original(task); }
    catch (reason) {
      if (reason instanceof RetentionExpired) setExpired(true);
      else setError(explain(reason));
    } finally { setBusy(false); }
  }
  return <section className="af-review">
    <h3>{taskTitle(row)}</h3>
    <p>{dispatchLabel(row.state)} · {task.shop_id} · {task.task_id}</p>
    {pruned && <p className="af-warning" role="status">{retentionNotice}</p>}
    <button type="button" onClick={download} disabled={busy || pruned || !canDownload}>
      {busy ? '正在核对原表…' : '下载原表 Excel'}
    </button>
    {!canDownload && !pruned && <small>当前账号缺少原表下载权限，请联系管理员。</small>}
    {error && <p role="alert">{error}</p>}
    {task.review_outcome && <p>原单复查结论 · {task.review_outcome}</p>}
    {result ? <ReviewResult result={result} retentionState={pruned ? 'DETAIL_PRUNED' : task.retention_state}
      complete={isTaskDetailComplete(row.state, task, result, pruned)}/>
      : <p>原单尚无核对明细。{task.browser_job && '已读取 ' + task.browser_job.read + ' / ' + task.browser_job.total}</p>}
  </section>;
}

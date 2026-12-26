import {useEffect, useState} from 'react';
import type {WorkbenchDetailContext} from '../../workspace/appRegistry';
import {dispatchLabel, taskTitle} from '../../api/platformTasks';
import {check, explain, RetentionExpired, reviewApi, type ReviewApi} from './api';
import {retentionNotice, scopeFor} from './constants';
import ReviewResult from './ReviewResult';
import type {Task} from './types';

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
  const result = (pruned && task.summary) || task.result || task.review_result || task.summary;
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
      complete={['COMPLETED','EXECUTION_COMPLETED'].includes(task.state) && (!task.browser_job || task.browser_job.status === 'COMPLETED')}/>
      : <p>原单尚无核对明细。{task.browser_job && '已读取 ' + task.browser_job.read + ' / ' + task.browser_job.total}</p>}
  </section>;
}

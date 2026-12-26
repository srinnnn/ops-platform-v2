import {useEffect, useRef, useState} from 'react';
import type {WorkbenchLaunchContext} from '../../workspace/appRegistry';
import {explain, reviewApi, type ReviewApi} from './api';
import {retentionNotice, scopeFor} from './constants';
import {runReview, type Submission} from './recovery';
import type {Task} from './types';
import {isTaskDetailComplete, selectTaskResult} from './AfHcoTaskDetailPanel';
import ReviewResult from './ReviewResult';
import WorkbookForm from './WorkbookForm';

export default function AfHcoLaunchPanel(context: WorkbenchLaunchContext) {
  if (!context.employee || !context.application.actions.includes('file.upload'))
    return <p role="alert">请联系管理员核对当前品牌的原表上传权限。</p>;
  return <Launch key={context.employee + ':' + context.brandId} {...context}/>;
}

function Launch(context: WorkbenchLaunchContext) {
  const {brandId, employee} = context;
  const [session, setSession] = useState<{api: ReviewApi; shop: string}>();
  const [ready, setReady] = useState(false);
  const [message, setMessage] = useState('正在核对店铺和原任务…');
  const [error, setError] = useState('');
  const [done, setDone] = useState<Task>();
  const [stop, setStop] = useState<() => void>();
  const run = useRef<(submission?: Submission) => void>(() => {});
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    const api = reviewApi(scopeFor(brandId), signal);
    let busy = false;
    let finished = false;
    let timer: number;
    let shop: string;
    let lastError = '';
    function retry() { timer = window.setTimeout(() => void start(), 10000); }
    async function start(submission?: Submission) {
      if (signal.aborted || busy || finished) return;
      busy = true;
      clearTimeout(timer);
      setReady(false);
      if (submission) setError('');
      try {
        if (!shop) {
          shop = await api.shop();
          if (!signal.aborted) setSession({api, shop});
        }
        const outcome = await runReview(api, employee, {
          message: setMessage, onStop: callback => setStop(() => callback),
        }, submission);
        if (signal.aborted) return;
        setError('');
        if (outcome.kind === 'ready') {
          setReady(true);
          setMessage('');
          setError(lastError);
          lastError = '';
        } else if (outcome.kind === 'waiting') {
          setMessage(outcome.message);
          retry();
        } else {
          finished = true;
          setDone(outcome.task);
          setMessage(outcome.task.state === 'CANCELLED' ? '已停止采集。' :
            outcome.task.state === 'FAILED' ? '原任务未完成，请在任务详情核对。' : '核对完成。');
        }
      } catch (reason) {
        if (signal.aborted) return;
        lastError = explain(reason);
        setMessage('正在核对原任务，结果不明时保留原单，禁止重复创建。');
        setError(lastError);
        if (submission) timer = window.setTimeout(() => void start(), 0);
        else retry();
      } finally { busy = false; }
    }
    run.current = start;
    const online = () => { if (!busy) void start(); };
    window.addEventListener('online', online);
    void start();
    return () => {
      window.removeEventListener('online', online);
      controller.abort();
      clearTimeout(timer);
    };
  }, [brandId, employee]);

  const pruned = done?.retention_state === 'DETAIL_PRUNED';
  const result = done && selectTaskResult(done, pruned);
  return <section className="af-review" aria-label="活动复查">
    {session && <h3>{session.shop} · 浏览器活动复查</h3>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
    {stop && <button type="button" onClick={stop}>停止采集</button>}
    {done ? <>
      <p>任务编号 {done.task_id}</p>
      {pruned && <p className="af-warning">{retentionNotice}</p>}
      {result && <ReviewResult result={result} retentionState={done.retention_state}
        complete={isTaskDetailComplete(done.state, done, result, pruned)}/>}
    </> : session && <WorkbookForm api={session.api} context={context} disabled={!ready} submit={input => run.current(input)}/>}
  </section>;
}

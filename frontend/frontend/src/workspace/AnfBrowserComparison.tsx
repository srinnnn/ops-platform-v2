import React, {useLayoutEffect, useRef, useState} from 'react';
import {ApiError} from '../api/core';
import {clearAnfWorkbookPreparation, type AnfPreview, type AnfScope} from '../api/anfReview';
import {checkBrowserPreview} from '../api/anfBrowserComparison';
import {createJob, jobRequest, type Job} from '../api/anfBrowserJobs';
import {platformTasksChanged} from '../api/platformTasks';
import './AnfBrowserComparison.css';

type Props = {
  scope: AnfScope; preview: AnfPreview; activityId: string; taskName: string; busy: boolean; suspended: boolean;
  onRunning: (running: boolean) => void; onDenied: (cause: unknown) => void; onSubmitted?: () => void; onFailed?: (message: string) => void;
};

const pluginMissing = '请安装或更新工作站 Chrome 插件，再刷新中台页面。';
const requestId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),
  byte => byte.toString(16).padStart(2, '0')).join('');

type Target = {type:'OPS_ANF_JOB_V1';extensionId?:undefined} | {type:'OPS_ANF_JOB_V2';extensionId:string};

// Bind delivery to the compatible extension that answered this ping. An ACK is not a claim.
async function exchange(signal: AbortSignal, delivery?: {target:Target;job:Job}): Promise<Target | null> {
  signal.throwIfAborted();
  const origin = window.location.origin;
  const id = requestId();
  return new Promise(resolve => {
    const timer = window.setTimeout(() => finish(null), delivery ? 8000 : 4000);
    function finish(target: Target | null) {
      window.clearTimeout(timer);
      window.removeEventListener('message', receive);
      signal.removeEventListener('abort', abort);
      resolve(target);
    }
    function abort() { finish(null); }
    function receive(event: MessageEvent) {
      const m = event.data;
      if (event.source !== window || event.origin !== origin || m?.requestId !== id) return;
      if (!delivery && m.type === 'OPS_ANF_READY_V1') {
        if (m.version === '0.1.1' && m.extensionId === undefined) finish({type:'OPS_ANF_JOB_V1'});
        else if (m.version === '1.0.0' && m.jobs === true && typeof m.extensionId === 'string' && /^[a-p]{32}$/.test(m.extensionId))
          finish({type:'OPS_ANF_JOB_V2',extensionId:m.extensionId});
        // Another installed extension may still answer the same ping.
      }
      if (delivery && m.type === 'OPS_ANF_JOB_ACK_V1' && m.extensionId === delivery.target.extensionId && typeof m.ok === 'boolean')
        finish(m.ok ? delivery.target : null);
    }
    window.addEventListener('message', receive);
    signal.addEventListener('abort', abort, {once: true});
    if (delivery) {
      const {target,job} = delivery;
      window.postMessage({...target,requestId:id,brand:job.brand,activityId:job.activity_id,
        preparation_id:job.preparation_id,preview_sha256:job.preview_sha256},origin);
    } else window.postMessage({type:'OPS_ANF_PING_V1',requestId:id},origin);
  });
}

export async function reconnect(job: Job, signal: AbortSignal) {
  if (job.status !== 'QUEUED') return false;
  const target = await exchange(signal);
  if (!target) return false;
  const current = await jobRequest(job.brand, 'get', job, signal);
  return current.status !== 'QUEUED' || !!await exchange(signal, {target, job:current});
}

export default function AnfBrowserComparison(props: Props) {
  const {scope, preview, activityId, taskName} = props;
  const key = JSON.stringify([scope, preview.preparation?.task_id, preview.preview_sha256, activityId, taskName]);
  return <ComparisonSession key={key} {...props}/>;
}

function ComparisonSession({scope, preview, activityId, taskName, busy, suspended, onRunning, onDenied, onSubmitted, onFailed}: Props) {
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const rejected = useRef(false);
  const active = useRef<AbortController | null>(null);
  const valid = /^P[0-9]{1,79}$/.test(activityId);
  const brand = preview.scope.brand;
  const permission = useRef<Promise<void> | null>(null);
  useLayoutEffect(() => {
    if (!suspended) return;
    let resume!: () => void;
    permission.current = new Promise(resolve => { resume = resolve; });
    return () => { permission.current = null; resume(); };
  }, [suspended]);
  useLayoutEffect(() => {
    function stop() {
      active.current?.abort();
      active.current = null;
      onRunning(false);
    }
    function clear() { stop(); setMessage(''); setError('登录状态已变化，请重新进入工作台核对任务。'); }
    window.addEventListener('portal-auth-expired', clear);
    window.addEventListener('pagehide', clear);
    return () => {
      window.removeEventListener('portal-auth-expired', clear);
      window.removeEventListener('pagehide', clear);
      stop();
    };
  }, [onRunning]);

  async function submit() {
    if (busy || suspended || !valid || active.current) return;
    const controller = new AbortController();
    const {signal} = controller;
    active.current = controller;
    onRunning(true);
    setError('');
    let attempted = submitted;
    const binding = {activity_id:activityId, preparation_id:preview.preparation!.task_id, preview_sha256:preview.preview_sha256!};
    async function checkAccess() {
      while (permission.current) await permission.current;
      signal.throwIfAborted();
    }
    async function lookup() {
      const current = await jobRequest(brand,'get',binding,signal);
      if (current.task_name !== taskName) throw new ApiError(409,'JOB_CONFLICT');
      return current;
    }
    try {
      setMessage('正在连接浏览器插件…');
      const target = await exchange(signal);
      if (!target) throw new Error(pluginMissing);
      await checkAccess();
      let job: Job;
      if (submitted) job = await lookup();
      else {
        checkBrowserPreview(scope, preview, activityId);
        setMessage('正在创建活动商品核对任务…');
        attempted = true;
        setSubmitted(true);
        try { job = await createJob(scope, preview, activityId, taskName, signal); }
        catch (cause) {
          if (signal.aborted || cause instanceof ApiError && [401,403].includes(cause.status)) throw cause;
          rejected.current = cause instanceof ApiError && [400,404,409,413,422].includes(cause.status);
          setMessage('正在核对建单结果，请勿重复提交。');
          job = await lookup();
        }
      }
      rejected.current = false;
      await checkAccess();
      try { clearAnfWorkbookPreparation(scope, preview.preparation!.key); }
      catch { /* The saved job is authoritative. Never retry its creation after a local storage error. */ }
      window.dispatchEvent(new Event(platformTasksChanged));
      if (job.status === 'QUEUED') {
        setMessage('任务已创建，正在等待插件接单。');
        const delivered = await exchange(signal, {target, job});
        await checkAccess();
        job = await lookup();
        for (let i = 0; delivered && job.status === 'QUEUED' && i < 8; i++) {
          await new Promise(resolve => window.setTimeout(resolve, 1200));
          await checkAccess();
          job = await lookup();
        }
      }
      await checkAccess();
      if (job.status === 'QUEUED') throw new Error('任务已创建，尚未确认插件接单。请保持 Chrome 打开并重新连接原任务。');
      if (job.status === 'FAILED') {
        const failure = '商品核对已中断，原任务已保留。请核对登录、店铺与活动，重新读取原表后再建单。';
        if (!onFailed) throw new Error(failure);
        onFailed(failure);
        return;
      }
      setAccepted(true);
      setMessage(job.status === 'COMPLETED' ? '核对已完成，请在复查工作台查看结果。' :
        '任务已接收，可关闭建单页。请保留插件打开的进度页和先锋页面。');
      onSubmitted?.();
    } catch (cause) {
      if (signal.aborted) return;
      setMessage('');
      if (rejected.current && cause instanceof ApiError && cause.code === 'BROWSER_JOB_NOT_FOUND') {
        attempted = false;
        rejected.current = false;
        setSubmitted(false);
        setError('任务未创建。请检查活动编号和原表范围后再试，也可以改用员工机。');
      } else if (cause instanceof ApiError && [401,403].includes(cause.status)) {
        setError('当前登录或权限已失效，请重新登录并确认应用权限。');
        onDenied(cause);
      } else if (cause instanceof Error && cause.name === 'Error') setError(cause.message);
      else setError(attempted ? '暂时无法确认接单状态。请查回原任务，不要重复建单。' : '原表预览已变化，请重新读取原表。');
    } finally {
      if (!signal.aborted) {
        active.current = null;
        if (!attempted) onRunning(false);
      }
    }
  }

  return <section className="anf-browser-comparison" aria-label="浏览器商品核对">
    <div className="anf-browser-heading">
      <h4>活动商品核对</h4>
      <span className="dw-task-state" data-tone={error ? 'amber' : 'blue'}>{error ? '待处理' : accepted ? '已接收' : message ? '处理中' : '待创建'}</span>
    </div>
    <p><strong>{brand === 'ANF' ? 'AF' : 'HCO'}{valid && ' · ' + activityId}</strong>
      {' · '}{preview.sheets.filter(sheet => !sheet.is_baseline).map(sheet =>
        sheet.sheet_name + '（' + sheet.unique_count + ' 件）').join('、')}</p>
    <p className="anf-browser-note">插件从先锋活动页面核对商品编号，无需员工机。不核对标签或活动冲突，不发送飞书提醒。</p>
    {!valid && <p>请填写以 P 开头的活动编号，再核对原表范围。</p>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
    {!message && <div className="anf-browser-actions">
      <button type="button" className="dw-button" disabled={busy || suspended || !valid}
        onClick={() => void submit()}>{submitted ? '查回并连接原任务' : '创建商品核对任务'}</button>
      <a href="/downloads" target="_blank" rel="noopener noreferrer">下载浏览器插件</a>
    </div>}
  </section>;
}

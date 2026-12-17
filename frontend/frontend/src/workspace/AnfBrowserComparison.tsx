import release from '../downloads/chromeRelease.json';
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

const pluginMissing = '请安装或更新“员工数字工作站”插件，再刷新中台和先锋工作台。';
const requestId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),
  byte => byte.toString(16).padStart(2, '0')).join('');

// A browser ACK confirms only the message delivery. The server must confirm the claim separately.
async function exchange(signal: AbortSignal, job?: Job): Promise<boolean> {
  signal.throwIfAborted();
  const origin = window.location.origin;
  const id = requestId();
  return new Promise(resolve => {
    const timer = window.setTimeout(() => finish(false), job ? 8000 : 4000);
    function finish(ok: boolean) {
      window.clearTimeout(timer);
      window.removeEventListener('message', receive);
      signal.removeEventListener('abort', abort);
      resolve(ok);
    }
    function abort() { finish(false); }
    function receive(event: MessageEvent) {
      const m = event.data;
      if (event.source !== window || event.origin !== origin || m?.requestId !== id) return;
      if (!job && m.type === 'OPS_ANF_READY_V1') finish(m.version === release.version || m.version === '0.2.0' || m.version === '0.2.1');
      if (job && m.type === 'OPS_ANF_JOB_ACK_V1' && typeof m.ok === 'boolean') finish(m.ok);
    }
    window.addEventListener('message', receive);
    signal.addEventListener('abort', abort, {once: true});
    window.postMessage(job ? {type:'OPS_ANF_JOB_V1', requestId:id, brand:job.brand, activityId:job.activity_id,
      preparation_id:job.preparation_id, preview_sha256:job.preview_sha256} : {type:'OPS_ANF_PING_V1', requestId:id}, origin);
  });
}

export const checkBrowserPlugin = (signal: AbortSignal) => exchange(signal);

export async function reconnect(job: Job, signal: AbortSignal) {
  if (job.status !== 'QUEUED' || job.scheduled_for || !await exchange(signal)) return false;
  const current = await jobRequest(job.brand, 'get', job, signal);
  if (job.execution_id !== current.execution_id || current.scheduled_for) return false;
  return current.status !== 'QUEUED' || exchange(signal, current);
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
      if (!await exchange(signal)) throw new Error(pluginMissing);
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
        const delivered = await exchange(signal, job);
        await checkAccess();
        job = await lookup();
        for (let i = 0; delivered && job.status === 'QUEUED' && i < 8; i++) {
          await new Promise(resolve => window.setTimeout(resolve, 1200));
          await checkAccess();
          job = await lookup();
        }
        if (delivered && job.status === 'QUEUED') {
          setMessage('任务已排队，插件会在前一项结束后自动接单。可在复查工作台查看进度。');
          onSubmitted?.();
          return;
        }
      }
      await checkAccess();
      if (job.status === 'QUEUED') throw new Error('任务已创建，尚未确认插件接单。请保持 Chrome 打开并重新连接原任务。');
      if (job.status === 'FAILED' || job.status === 'CANCELLED') {
        const failure = job.status === 'CANCELLED' ? '任务已取消，可在复查工作台查看记录。' :
          '商品核对已中断，原任务已保留。请到复查工作台核实并恢复原任务。';
        if (!onFailed) throw new Error(failure);
        onFailed(failure);
        return;
      }
      setAccepted(true);
      setMessage(job.status === 'COMPLETED' ? '核对已完成，请在复查工作台查看结果。' :
        '插件已接单，可以关闭建单窗口。请保持中台和先锋工作台打开。');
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
    <p className="anf-browser-note">插件在后台核对活动商品、时间和展示标签，无需员工机。请保持中台和先锋工作台登录，优惠能否叠加需人工确认。</p>
    {!valid && <p>请填写以 P 开头的活动编号，再核对原表范围。</p>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
    {!message && <div className="anf-browser-actions">
      <button type="button" className="dw-button" disabled={busy || suspended || !valid}
        onClick={() => void submit()}>{submitted ? '查回并连接原任务' : '创建商品核对任务'}</button>
      <a className="dw-text-link" href="/downloads" target="_blank" rel="noopener noreferrer">下载浏览器插件</a>
    </div>}
  </section>;
}

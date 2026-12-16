import React, {useEffect, useRef, useState} from 'react';
import {ApiError} from '../api/core';
import {jobRequest, listJobs, type Job} from '../api/anfBrowserJobs';
import {platformTasksChanged} from '../api/platformTasks';
import {reconnect} from './AnfBrowserComparison';
import './AnfBrowserComparison.css';

const stages: Record<Job['stage'], string> = {
  QUEUED:'等待插件接单', CHECK_LOGIN:'正在核对先锋登录状态', LOGIN_REQUIRED:'等待登录先锋',
  SHOP:'正在核对店铺', ACTIVITY:'正在查找活动', READ:'正在读取活动商品',
  VERIFY:'正在复核商品范围', COMPLETED:'核对完成', FAILED:'核对未完成',
};

export function JobProgress({job}: {job: Job}) {
  const tone = job.status === 'COMPLETED' ? 'green' : job.status === 'FAILED' ? 'red' :
    job.stage === 'LOGIN_REQUIRED' || job.status === 'QUEUED' ? 'amber' : 'blue';
  return <div className="anf-browser-progress">
    <div className="anf-browser-heading">
      <span className="dw-task-state" data-tone={tone}>{stages[job.stage]}</span>
      {job.total > 0 && <span>已读取 {job.read} / {job.total} 条</span>}
    </div>
    {job.status === 'RUNNING' && job.total > 0 &&
      <progress aria-label="先锋商品读取进度" value={job.read} max={job.total}/>}
    {job.status === 'RUNNING' && <p className="anf-browser-note">
      {job.stage === 'LOGIN_REQUIRED' ? '请在插件打开的先锋页面登录，登录后自动继续。' :
        '请保留插件打开的任务进度页和先锋页面，关闭这些页面或 Chrome 会中断核对。'}</p>}
    {job.status === 'FAILED' && <p className="anf-browser-note">没有可确认的商品结果。请核对登录、店铺与活动，重新读取原表后创建新任务。</p>}
  </div>;
}

export function JobResult({job}: {job: Job}) {
  if (job.status !== 'COMPLETED' || !job.result) return null;
  const {result} = job;
  const differences = result.sheets.filter(sheet => sheet.status === 'MISMATCH').length;
  return <section aria-label="商品核对结果" className="anf-browser-result">
    <p><strong>{differences ? differences + ' 张工作表存在商品差异' : '商品编号一致'}</strong>
      {' · '}活动去重后 {result.sheets[0].backend_unique_count} 件商品</p>
    <p className="anf-browser-note">本次仅核对商品编号，未核对标签或活动冲突。</p>
    {result.sheets.map(sheet => <div key={sheet.sheet_name}>
      <p><strong>{sheet.sheet_name}</strong> · 原表去重后 {sheet.file_unique_count} 件，与活动相同 {sheet.matched_count} 件</p>
      <Differences label="原表有，活动缺少" items={sheet.missing_in_activity}/>
      <Differences label="活动有，原表没有" items={sheet.extra_in_activity}/>
    </div>)}
  </section>;
}

function Differences({label, items}: {label: string; items: string[]}) {
  const count = label + ' ' + items.length + ' 件';
  if (!items.length) return <p>{count}</p>;
  return <details><summary>{count}，查看全部编号</summary>
    <div className="anf-browser-codes" tabIndex={0} role="region" aria-label={label}>{items.join('\n')}</div>
  </details>;
}

function HistoryItem({job, refresh}: {job: Job; refresh: () => void}) {
  const [detail, setDetail] = useState<Job>();
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  async function inspect() {
    if (active.current) return;
    if (detail) { setDetail(undefined); return; }
    const controller = new AbortController();
    const {signal} = controller;
    active.current = controller;
    setPending(true);
    setNotice('');
    try {
      if (job.status === 'QUEUED') {
        const delivered = await reconnect(job, signal);
        if (!signal.aborted) {
          setNotice(delivered ? '正在核对插件接单状态。' : '暂未连接插件。请安装或更新插件，刷新工作台后连接原任务。');
          refresh();
        }
      } else {
        const current = await jobRequest(job.brand, 'get', job, signal);
        if (current.status !== 'COMPLETED' || current.task_name !== job.task_name || current.total !== job.total)
          throw new ApiError(200, 'INVALID_RESPONSE');
        if (!signal.aborted) setDetail(current);
      }
    } catch {
      if (!signal.aborted) setNotice('暂时无法核实这条任务，请重新读取记录。');
    } finally {
      if (!signal.aborted) { active.current = null; setPending(false); }
    }
  }

  return <li>
    <div className="anf-browser-heading">
      <div><strong>{job.task_name}</strong> · {job.brand === 'ANF' ? 'AF' : 'HCO'} · {job.activity_id}</div>
      {(job.status === 'COMPLETED' || job.status === 'QUEUED') &&
        <button type="button" className="dw-button" disabled={pending} onClick={() => void inspect()}>
          {pending ? '正在核实…' : job.status === 'QUEUED' ? '连接原任务' : detail ? '收起结果' : '查看结果'}
        </button>}
    </div>
    <JobProgress job={job}/>
    {notice && <p role="status">{notice}</p>}
    {detail && <JobResult job={detail}/>}
  </li>;
}

export default function AnfJobHistory({brand}: {brand: Job['brand']}) {
  return <History key={brand} brand={brand}/>;
}

function History({brand}: {brand: Job['brand']}) {
  const [rows, setRows] = useState<Job[]>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(previous => previous + 1);

  useEffect(() => {
    let timer: number;
    const controller = new AbortController();
    const {signal} = controller;
    async function load() {
      try {
        const jobs = await listJobs(brand, signal);
        if (signal.aborted) return;
        setError('');
        setRows(jobs);
        if (jobs.some(job => job.status === 'QUEUED' || job.status === 'RUNNING'))
          timer = window.setTimeout(load, 5000);
      } catch (cause) {
        if (signal.aborted) return;
        setRows(undefined);
        setError(cause instanceof ApiError && [401,403].includes(cause.status)
          ? '当前登录或权限已失效，请重新登录并核实权限。' : '暂时无法读取核对任务。请重新读取记录。');
      }
    }
    function stop() { controller.abort(); window.clearTimeout(timer); }
    function expired() { stop(); setRows(undefined); setError('登录已失效，请重新登录。'); }
    void load();
    window.addEventListener(platformTasksChanged, refresh);
    window.addEventListener('portal-auth-expired', expired);
    return () => {
      stop();
      window.removeEventListener(platformTasksChanged, refresh);
      window.removeEventListener('portal-auth-expired', expired);
    };
  }, [brand, revision]);

  return <section aria-label="活动商品核对记录" className="anf-browser-comparison">
    <div className="anf-browser-heading">
      <h3>{brand==='ANF'?'AF':'HCO'} · 活动商品核对</h3>
      <button type="button" className="dw-button" onClick={refresh}>刷新核对记录</button>
    </div>
    {error ? <p role="alert">{error}</p> : !rows ? <p role="status">正在读取核对任务…</p> :
      !rows.length ? <p className="anf-browser-note">本品牌暂无浏览器商品核对任务。</p> :
      <ul className="anf-browser-jobs">{rows.map(job =>
        <HistoryItem key={job.preparation_id + job.preview_sha256 + job.activity_id + job.status} job={job} refresh={refresh}/>
      )}</ul>}
  </section>;
}

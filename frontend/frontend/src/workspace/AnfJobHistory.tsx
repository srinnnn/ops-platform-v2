import React, {useEffect, useRef, useState} from 'react';
import {ApiError} from '../api/core';
import {jobRequest, listJobs, type Job} from '../api/anfBrowserJobs';
import type {BrowserReview} from '../api/anfBrowserComparison';
import './AnfJobHistory.css';
import {reconnect} from './AnfBrowserComparison';
import './AnfBrowserComparison.css';

const stages: Record<Job['stage'], string> = {
  QUEUED:'等待插件接单', CHECK_LOGIN:'正在核对先锋登录状态', LOGIN_REQUIRED:'等待登录先锋',
  SHOP:'正在核对店铺', ACTIVITY:'正在查找活动', READ:'正在读取活动商品',
  VERIFY:'正在核验活动与商品', COMPLETED:'待查看结论', FAILED:'核对未完成', CANCELLED:'已取消',
};

function conclusion(job: Job) {
  if(job.status==='QUEUED' && job.scheduled_for) return '已排期';
  if(job.status !== 'COMPLETED' || !job.result) return stages[job.stage];
  if(job.result.sheets.some(s=>s.status==='MISMATCH'))return '商品有差异';
  return job.result.review ? '规则待确认' : '仅商品一致';
}

function JobBadge({job}: {job: Job}) {
  const tone = job.status === 'COMPLETED' ? 'amber' : job.status === 'FAILED' ? 'red' :
    job.status === 'CANCELLED' ? 'neutral' :
    job.stage === 'LOGIN_REQUIRED' || job.status === 'QUEUED' ? 'amber' : 'blue';
  return <span className="dw-task-state" data-tone={tone}>{conclusion(job)}</span>;
}

export function JobProgress({job, compact=false}: {job: Job; compact?: boolean}) {
  return <div className="anf-browser-progress">
    <div className="anf-browser-heading">
      {!compact && <JobBadge job={job}/>}
      {job.total > 0 && <span>已读取 {job.read} / {job.total} 条</span>}
    </div>
    {job.status === 'RUNNING' && job.total > 0 &&
      <progress aria-label="先锋商品读取进度" value={job.read} max={job.total}/>}
    {job.status === 'RUNNING' && <p className="anf-browser-note">
      {job.stage === 'LOGIN_REQUIRED' ? '请在先锋完成登录，登录后会自动继续。' :
        '请保持先锋和中台工作台打开，可以关闭建单窗口。'}</p>}
    {job.status === 'QUEUED' && <p className="anf-browser-note">{job.scheduled_for
      ? '计划时间（北京时间）'+new Date(job.scheduled_for).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})+'。中台确认派发后，插件会自动接单。'
      : '请保持先锋和中台工作台打开，等待插件接单。'}</p>}
    {job.status === 'FAILED' && <p className="anf-browser-note">未取得完整结果。请确认先锋已登录、店铺与活动正确。{!job.execution_id && '恢复原任务会重新核对全部商品，无需重新建单。'}</p>}
  </div>;
}

export function JobResult({job}: {job: Job}) {
  if (job.status !== 'COMPLETED' || !job.result) return null;
  const {result} = job;
  const differences = result.sheets.filter(sheet => sheet.status === 'MISMATCH').length;
  return <section aria-label="商品核对结果" className="anf-browser-result">
    <p><strong>{differences ? differences + ' 张工作表存在商品差异' : '商品编号一致'}</strong>
      {' · '}活动去重后 {result.sheets[0].backend_unique_count} 件商品</p>
    {result.review ? <ReviewSummary review={result.review}/> :
      <p className="anf-browser-note">本次仅核对商品编号，未核对标签或活动冲突。</p>}
    {result.sheets.map(sheet => <div key={sheet.sheet_name}>
      <p><strong>{sheet.sheet_name}</strong> · 原表去重后 {sheet.file_unique_count} 件，与活动相同 {sheet.matched_count} 件</p>
      <Differences label="原表有，活动缺少" items={sheet.missing_in_activity}/>
      <Differences label="活动有，原表没有" items={sheet.extra_in_activity}/>
    </div>)}
  </section>;
}

function ReviewSummary({review}: {review: BrowserReview}) {
  const {activity, list_total, overlaps, elapsed_ms} = review;
  const duration = elapsed_ms < 1000 ? elapsed_ms + ' 毫秒' : elapsed_ms / 1000 + ' 秒';
  return <div className="anf-review-summary">
    <p>活动时间 {activity.start} 至 {activity.end}</p>
    <p>展示标签 {activity.label.trim() || '未填写'} · 活动列表共 {list_total} 项 · 采集与核验耗时 {duration}</p>
    <p><strong>{overlaps.length ? '与当前活动时间重叠的生效中活动 ' + overlaps.length + ' 项' : '其他生效中的活动没有时间重叠'}</strong></p>
    <p>本次仅核对当前生效的活动，未包含尚未开始的活动。</p>
    {overlaps.length > 0 && <ul className="anf-review-peers">
      {overlaps.map(peer => <li key={peer.id}>
        <div><strong>{peer.id}</strong> · {peer.start} 至 {peer.end}</div>
        <div>共同商品 {peer.shared_count} 件{peer.all_products && '（适用全部商品）'} · 展示标签 {peer.label.trim() || '未填写'}
          {peer.same_label ? '（与目标相同）' : peer.label.trim() && activity.label.trim() ? '（与目标不同）' : ''}</div>
      </li>)}
    </ul>}
    <p className="anf-review-pending">展示标签的独立有效期待确认。{overlaps.length > 0 &&
      '优惠能否叠加待确认，请核对先锋活动规则。时间或商品重叠不能直接判定为冲突。'}</p>
  </div>;
}

function Differences({label, items}: {label: string; items: string[]}) {
  const count = label + ' ' + items.length + ' 件';
  if (!items.length) return <p>{count}</p>;
  return <details><summary>{count}，查看全部编号</summary>
    <div className="anf-browser-codes" tabIndex={0} role="region" aria-label={label}>{items.join('\n')}</div>
  </details>;
}

type Action = 'inspect' | 'connect' | 'resume' | 'cancel' | 'check';

export function HistoryItem({job, refresh, brandLabel, createdAt, linked=false}: {job: Job; linked?: boolean; brandLabel?: string; createdAt?: string; refresh: (receipt?: Job) => void}) {
  const [detail, setDetail] = useState<Job>();
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [unknown, setUnknown] = useState<'cancel'|'resume'>();
  const [notice, setNotice] = useState<{status: Job['status']; text: string}>();
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const canCancel = (job.status === 'QUEUED' && !job.scheduled_for) || job.status === 'RUNNING';
  const uncertain = unknown && job.status !== 'CANCELLED' && job.status !== 'COMPLETED';

  async function run(action: Action) {
    if (active.current) return;
    if (action === 'inspect' && expanded) { setExpanded(false); return; }
    const controller = new AbortController();
    const {signal} = controller;
    active.current = controller;
    setPending(true);
    setConfirmCancel(false);
    setNotice(undefined);
    const mutation = action === 'cancel' || action === 'resume';
    try {
      let current = job;
      if (mutation) {
        try {
          current = await jobRequest(job.brand, action, job, signal);
        } catch (cause) {
          if (signal.aborted || cause instanceof ApiError && [401,403].includes(cause.status)) throw cause;
          // A write can commit even when its reply is lost. Only read back the original task.
          current = await jobRequest(job.brand, 'get', job, signal);
        }
      } else if (action !== 'connect') {
        current = await jobRequest(job.brand, 'get', job, signal);
      }
      if (signal.aborted) return;
      if (current.task_name !== job.task_name) throw new ApiError(200, 'INVALID_RESPONSE');
      if (action === 'inspect') {
        if (current.status !== 'COMPLETED' || current.total !== job.total) throw new ApiError(200, 'INVALID_RESPONSE');
        setDetail(current);
        setExpanded(true);
        return;
      }
      const intent = action === 'check' ? unknown : action;
      setUnknown(undefined);
      if ((intent === 'resume' || intent === 'connect') && current.status === 'QUEUED') {
        const delivered = await reconnect(current, signal).catch(() => false);
        if (signal.aborted) return;
        setNotice({status: current.status, text: delivered ? '正在核对插件接单状态。' : '暂未连接插件。请检查员工数字工作站插件，再连接原任务。'});
      } else if (intent === 'cancel' && current.status !== 'CANCELLED') {
        setNotice({status: current.status, text: '未确认取消，已显示原任务最新状态。'});
      } else if (intent === 'resume' && current.status === 'FAILED') {
        setNotice({status: current.status, text: '原任务仍未完成，请核实先锋登录和活动范围。'});
      }
      refresh(action === 'connect' ? undefined : current);
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && [401,403].includes(cause.status)) {
        refresh();
        setNotice({status: job.status, text: '登录或权限已失效，请重新登录并核实权限。'});
      } else if (mutation || action === 'check') {
        if (mutation) setUnknown(action);
      } else {
        setNotice({status: job.status, text: '暂时无法核实这条任务，请重新读取记录。'});
      }
    } finally {
      if (!signal.aborted) { active.current = null; setPending(false); }
    }
  }

  function button(label: string, action: Action) {
    return <button type="button" className="dw-button" disabled={pending} onClick={() => void run(action)}>{label}</button>;
  }

  const reviewed = detail ?? job;
  const sheet = reviewed.result?.sheets.length===1 ? reviewed.result.sheets[0] : null;
  return <li className="dw-home-task-row anf-review-row">
    <div>
      <strong>{job.task_name}</strong>
      <small>{brandLabel ?? (job.brand === 'ANF' ? 'AF' : 'HCO')} · 活动复查 · 浏览器插件
        {!job.task_name.split(/\s+/).includes(job.activity_id) && ' · ' + job.activity_id}{createdAt && ' · 创建于 ' + createdAt}
        {job.status==='COMPLETED' && <> · <span>执行结束</span></>}</small>
      {sheet && sheet.status==='MISMATCH' && <small>活动缺少 {sheet.missing_in_activity.length} 件，原表未列 {sheet.extra_in_activity.length} 件</small>}
      {reviewed.result?.review && <small>展示标签有效期{reviewed.result.review.overlaps.length ? '和优惠叠加规则' : ''}待确认</small>}
    </div>
    {uncertain ? <span className="dw-task-state" data-tone="amber">待核实</span> : <JobBadge job={reviewed}/>}
      <div className="anf-job-actions">
        {uncertain ? button('核实原任务', 'check') : confirmCancel && canCancel ? <>
          <span>取消后将停止本次核对。</span>
          <button type="button" className="dw-button" onClick={() => setConfirmCancel(false)}>保留任务</button>
          {button('确认取消', 'cancel')}
        </> : <>
          {job.status === 'COMPLETED' && button(expanded ? '收起结果' : '查看结果', 'inspect')}
          {!linked && job.status === 'QUEUED' && button('连接原任务', 'connect')}
          {!linked && job.status === 'FAILED' && button('恢复原任务', 'resume')}
          {canCancel && <button type="button" className="dw-button" disabled={pending} onClick={() => setConfirmCancel(true)}>取消任务</button>}
        </>}
      </div>
    {uncertain ? <p role="alert">操作结果待确认，请核实原任务，暂勿重复提交。</p> : job.status !== 'COMPLETED' && <JobProgress job={job} compact/>}
    {pending && <p role="status">正在核实原任务…</p>}
    {notice?.status === job.status && <p role="status">{notice.text}</p>}
    {expanded && detail && job.status === 'COMPLETED' && <JobResult job={detail}/>}
  </li>;
}

export default function AnfJobHistory({brand}: {brand: Job['brand']}) {
  const {rows, refresh, error} = useReviewJobs(brand);
  if(error) return <p role="alert">{error}</p>;
  return <ul className="dw-task-list">{rows?.map(job=>
    <HistoryItem key={job.preparation_id} linked={!!job.execution_id} job={job} refresh={refresh}/>)}</ul>;
}

export function useReviewJobs(brand: Job['brand'] | null, retry=0) {
  const loaded = useRef<Job['brand'] | null>(null);
  const [rows, setRows] = useState<Job[]>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(previous => previous + 1);
  function applyReceipt(receipt?: Job) {
    if (receipt) setRows(previous => previous?.map(row =>
      row.preparation_id === receipt.preparation_id && row.preview_sha256 === receipt.preview_sha256 &&
      row.brand===receipt.brand && row.activity_id === receipt.activity_id ? {...row, ...receipt} : row));
    refresh();
  }

  useEffect(() => {
    if(loaded.current!==brand) {setRows(undefined); setError(''); loaded.current=brand;}
    if(!brand)return;
    const requested = brand;
    let timer: number;
    const controller = new AbortController();
    const {signal} = controller;
    async function load() {
      try {
        const jobs = await listJobs(requested, signal);
        if (signal.aborted) return;
        setError('');
        setRows(jobs);
        if (jobs.some(job => !job.scheduled_for && (job.status === 'QUEUED' || job.status === 'RUNNING')))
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
    window.addEventListener('portal-auth-expired', expired);
    return () => {
      stop();
      window.removeEventListener('portal-auth-expired', expired);
    };
  }, [brand, revision, retry]);
  const visible = brand && loaded.current === brand;
  return {rows: visible ? rows : undefined, error: visible ? error : '', refresh: applyReceipt};
}

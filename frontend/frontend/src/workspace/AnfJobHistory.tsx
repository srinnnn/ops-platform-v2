import React, {useEffect, useRef, useState} from 'react';
import {ApiError} from '../api/core';
import {jobRequest, listJobs, type Job} from '../api/anfBrowserJobs';
import type {BrowserComparison, BrowserReview} from '../api/anfBrowserComparison';
import './AnfJobHistory.css';
import {reconnect} from './AnfBrowserComparison';
import './AnfBrowserComparison.css';

const stages: Record<Job['stage'], string> = {
  QUEUED:'等待插件接单', CHECK_LOGIN:'正在核对先锋登录状态', LOGIN_REQUIRED:'等待登录先锋',
  SHOP:'正在核对店铺', ACTIVITY:'正在查找活动', READ:'正在读取活动商品',
  VERIFY:'正在核验活动与商品', COMPLETED:'待查看结论', FAILED:'核对未完成', CANCELLED:'已取消',
};

function conclusion(job: Job) {
  if (job.status !== 'COMPLETED' || !job.result) {
    const label = job.status === 'QUEUED' && job.scheduled_for ? '已排期' : stages[job.stage];
    const tone = job.status === 'FAILED' ? 'red' : job.status === 'CANCELLED' ? 'neutral' :
      job.stage === 'LOGIN_REQUIRED' || job.status === 'QUEUED' || job.status === 'COMPLETED' ? 'amber' : 'blue';
    return {label, tone};
  }
  const check = job.result.review?.duplicate_check;
  if (check?.matches.length) return {label: '重复促销风险', tone: 'amber'};
  if (!check || check.pending_ids.length) return {label: '重复促销待核实', tone: 'amber'};
  if (job.result.sheets.some(s => s.status === 'MISMATCH')) return {label: '商品有差异', tone: 'amber'};
  return {label: '未发现重复促销', tone: 'neutral'};
}

function JobBadge({job}: {job: Job}) {
  const {label, tone} = conclusion(job);
  return <span className="dw-task-state" data-tone={tone}>{label}</span>;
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

type Sheet = BrowserComparison['sheets'][number];

function differences(sheet: Sheet) {
  return [
    {label: '先锋缺少', items: sheet.missing_in_activity},
    {label: '原表缺少', items: sheet.extra_in_activity},
  ].filter(group => group.items.length);
}

function PromotionVerdict({review}: {review?: BrowserReview}) {
  const check = review?.duplicate_check;
  const hits = check?.matches.length;
  const pending = check?.pending_ids.length;
  if (check && !hits && !pending) return <strong>未发现重复促销</strong>;
  return <strong className="anf-review-risk">
    {hits ? '发现重复促销风险 · ' + hits + ' 个活动' : '重复促销待核实'}
    {!!pending && (hits ? '，另有 ' + pending + ' 个活动待核实' : ' · ' + pending + ' 个活动')}
  </strong>;
}

export function JobResult({job}: {job: Job}) {
  if (job.status !== 'COMPLETED' || !job.result) return null;
  const {sheets, review} = job.result;
  const changed = sheets.filter(sheet => sheet.status === 'MISMATCH');
  return <section aria-label="商品核对结果" className="anf-browser-result">
    <PromotionVerdict review={review}/>
    {changed.length ? <div className="anf-review-differences">
      <strong>商品差异</strong>
      <div>{changed.map(sheet => <div key={sheet.sheet_name} className="anf-review-sheet">
        {sheets.length > 1 && <span>{sheet.sheet_name}</span>}
        {differences(sheet).map(group => <ProductCodes key={group.label} {...group}
          context={sheets.length > 1 ? sheet.sheet_name : undefined}/>)}
      </div>)}</div>
    </div> : <strong>商品编号一致</strong>}
    <details className="anf-review-summary">
      <summary>核对明细</summary>
      {review ? <ReviewEvidence review={review}/> :
        <p>本次仅核对商品编号。请在先锋核对同期活动、展示标签和优惠规则。</p>}
      <p>先锋去重后 {sheets[0].backend_unique_count} 件商品</p>
      {sheets.map(sheet => <p key={sheet.sheet_name}>
        <strong>{sheet.sheet_name}</strong> · 原表去重后 {sheet.file_unique_count} 件，与先锋相同 {sheet.matched_count} 件
      </p>)}
    </details>
  </section>;
}

function ReviewEvidence({review}: {review: BrowserReview}) {
  const {activity, list_total, overlaps, elapsed_ms, duplicate_check: check} = review;
  const matches = new Map(check?.matches.map(match => [match.id, match]));
  const pending = check?.pending_ids ?? [];
  const duration = elapsed_ms < 1000 ? elapsed_ms + ' 毫秒' : elapsed_ms / 1000 + ' 秒';
  const peers = matches.size ? [...overlaps].sort((a, b) => Number(matches.has(b.id)) - Number(matches.has(a.id))) : overlaps;
  return <>
    <p>{activity.id} · 活动时间（北京时间）{activity.start} 至 {activity.end}</p>
    <p>展示标签 {activity.label.trim() || '未填写'}{activity.all_products && ' · 适用全部商品'}</p>
    {check ? <>
      <p>核对同店同类优惠（含未开始的活动）。同一商品在同一时段参加多个活动时提示风险。</p>
      {!!pending.length && !matches.size && !!overlaps.length && <p>已核实的同期活动没有共同商品。</p>}
      {pending.length > 0 && <p className="anf-review-pending">
        {pending.length} 个活动待核实（{pending.join('、')}），请在先锋核对活动状态和商品范围。</p>}
    </> : <>
      <p>本次仅核对当时生效的活动，未包含尚未开始的活动。请在先锋核对同期活动。</p>
      {!overlaps.length && <p>其他生效中的活动没有时间重叠。</p>}
    </>}
    {peers.length > 0 && <ul className="anf-review-peers">
      {peers.map(peer => {
        const match = matches.get(peer.id);
        return <li key={peer.id} className={match && 'anf-review-match'}>
          <div><strong>{peer.id}</strong>{match && ' · 重复促销风险'} · {peer.start} 至 {peer.end}</div>
          {match && <div className="anf-review-pending">重叠时段 {match.start} 至 {match.end}</div>}
          <div>{!match && '共同商品 ' + peer.shared_count + ' 件 · '}展示标签 {peer.label.trim() || '未填写'}
            {peer.same_label ? '（与目标相同）' : peer.label.trim() && activity.label.trim() ? '（与目标不同）' : ''}
            {peer.all_products && ' · 适用全部商品'}</div>
          {match && <ProductCodes label="共同商品" context={peer.id} items={match.codes}/>}
        </li>;
      })}
    </ul>}
    <p className="anf-review-pending">
      {review.label_validity === 'UNCONFIRMED' && '展示标签的独立有效期待确认。'}
      {peers.some(peer => peer.rule_status === 'REVIEW_REQUIRED') &&
        '优惠能否叠加、实际结算优惠待确认，请核对先锋活动规则。'}
    </p>
    <p>活动列表共 {list_total} 项 · 采集与核验耗时 {duration}</p>
  </>;
}

function ProductCodes({label, items, context}: {label: string; items: string[]; context?: string}) {
  const name = context ? context + ' ' + label : label;
  return <details>
    <summary aria-label={name + ' ' + items.length + ' 件，查看全部编号'}>{label} {items.length} 件</summary>
    <div className="anf-browser-codes" tabIndex={0} role="region" aria-label={name}>{items.join('\n')}</div>
  </details>;
}

function ResultNote({result}: {result: BrowserComparison}) {
  const {sheets, review} = result;
  const check = review?.duplicate_check;
  const notes: string[] = [];
  if (check?.matches.length && check.pending_ids.length) notes.push('另有 ' + check.pending_ids.length + ' 个活动待核实');
  if (sheets.length === 1) {
    for (const {label, items} of differences(sheets[0])) notes.push(label + ' ' + items.length + ' 件');
  } else {
    const count = sheets.filter(sheet => sheet.status === 'MISMATCH').length;
    if (count) notes.push(count + ' 张工作表有商品差异');
  }
  return notes.length ? <small>{notes.join(' · ')}</small> : null;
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
  return <li className="dw-home-task-row anf-review-row">
    <div>
      <strong>{job.task_name}</strong>
      <small>{brandLabel ?? (job.brand === 'ANF' ? 'AF' : 'HCO')} · 活动复查 · 浏览器插件
        {!job.task_name.split(/\s+/).includes(job.activity_id) && ' · ' + job.activity_id}{createdAt && ' · 创建于 ' + createdAt}
        {job.status==='COMPLETED' && <> · <span>执行结束</span></>}</small>
      {!expanded && reviewed.result && <ResultNote result={reviewed.result}/>}
    </div>
    {uncertain ? <span className="dw-task-state" data-tone="amber">待核实</span> : !expanded && <JobBadge job={reviewed}/>}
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

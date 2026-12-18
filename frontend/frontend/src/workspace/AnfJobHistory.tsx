import React, {useEffect, useRef, useState} from 'react';
import {ApiError} from '../api/core';
import {jobRequest, listJobs, type Job} from '../api/anfBrowserJobs';
import type {BrowserComparison, BrowserReview, PeriodCheck, Promotion} from '../api/anfBrowserComparison';
import './AnfJobHistory.css';
import {reconnect} from './AnfBrowserComparison';
import './AnfBrowserComparison.css';

const stages: Record<Job['stage'], string> = {
  QUEUED:'等待插件接单', CHECK_LOGIN:'正在核对 Pioneer 登录状态', LOGIN_REQUIRED:'等待登录 Pioneer',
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
  const promotion = promotionConclusion(job.result.review);
  if (promotion.tone === 'neutral') {
    const period = periodConclusion(job.result.review?.period_check);
    if (period?.warning) return {label: period.label, tone: 'amber'};
    if (job.result.sheets.some(s => s.status === 'MISMATCH')) return {label: '商品有差异', tone: 'amber'};
  }
  return promotion;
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
      <progress aria-label="Pioneer 商品读取进度" value={job.read} max={job.total}/>}
    {job.status === 'RUNNING' && <p className="anf-browser-note">
      {job.stage === 'LOGIN_REQUIRED' ? '请在 Pioneer 完成登录，登录后会自动继续。' :
        '请保持 Pioneer 和中台工作台打开，可以关闭建单窗口。'}</p>}
    {job.status === 'QUEUED' && <p className="anf-browser-note">{job.scheduled_for
      ? '计划时间（北京时间）'+new Date(job.scheduled_for).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})+'。中台确认派发后，插件会自动接单。'
      : '请保持 Pioneer 和中台工作台打开，等待插件接单。'}</p>}
    {job.status === 'FAILED' && <p className="anf-browser-note">未取得完整结果。请确认 Pioneer 已登录、店铺与活动正确。{!job.execution_id && '恢复原任务会重新核对全部商品，无需重新建单。'}</p>}
  </div>;
}

type Sheet = BrowserComparison['sheets'][number];

function differences(sheet: Sheet) {
  return [
    {label: '活动缺少', items: sheet.missing_in_activity},
    {label: '本次范围未列', items: sheet.extra_in_activity},
  ].filter(group => group.items.length);
}

function crossPromotionScope(review: BrowserReview) {
  if (review.activity.sub_type) return '商品促销';
  if (review.item_activity && (review.activity.kind === 0 || review.activity.kind === 2)) return '折扣和满减';
  return undefined;
}

const itemOffers = new Map([[2, '折扣'], [0, '满减'], [3, '满赠'], [11, '满送'], [9, '买免'], [17, '单品减'], [23, '第 N 件折扣']]);
function offerName(review: BrowserReview, promotion: Promotion) {
  if (promotion.sub_type === 'ITEM_ACTIVITY' || !promotion.sub_type && crossPromotionScope(review)) {
    return itemOffers.get(promotion.kind);
  }
}

function promotionConclusion(review?: BrowserReview) {
  if (!review?.duplicate_check) return {label: '重复促销待核实', tone: 'amber'};
  const {matches, pending_ids} = review.duplicate_check;
  const cross = crossPromotionScope(review);
  if (matches.length) return {label: cross ? '同期多活动待确认' : '同类促销重复风险', tone: 'amber'};
  if (pending_ids.length) return {label: cross ? '同期活动待核实' : '同类促销待核实', tone: 'amber'};
  return {label: cross ? '未发现同期商品重合' : '未发现同类重复促销', tone: 'neutral'};
}

function combination(review: BrowserReview, peer: Promotion) {
  if (!crossPromotionScope(review)) return '同类优惠';
  const target = offerName(review, review.activity);
  const other = offerName(review, peer);
  if (!target && !other) return '多项商品促销';
  if (target === '满减' && other === '折扣') return '折扣＋满减';
  return [target || '其他商品促销', other || '其他商品促销'].join('＋');
}

function combinations(review: BrowserReview) {
  const pairs = review.overlaps.filter(peer => peer.shared_count > 0).map(peer => combination(review, peer));
  return [...new Set(pairs)].join('、');
}

function PromotionVerdict({review}: {review?: BrowserReview}) {
  const {label, tone} = promotionConclusion(review);
  const hits = review?.duplicate_check?.matches.length;
  const pending = review?.duplicate_check?.pending_ids.length;
  if (tone === 'neutral') return <strong>{label}</strong>;
  return <strong className="anf-review-risk">
    {hits && review ? <>
      {combinations(review)} · 与 {hits} 个同期活动有共同商品，请确认是否应同时参加
    </> : label}
    {!!pending && (hits ? '。另有 ' + pending + ' 个活动待核实' : ' · ' + pending + ' 个活动')}
  </strong>;
}

const periodLabels = {MISMATCH:'不一致', UNCONFIRMED:'待核实', NOT_PROVIDED:'未填写', MATCH:'一致'};
function periodConclusion(groups?: PeriodCheck[]) {
  if (!groups) return;
  if (!groups.length) return {summary:'没有共同商品，未核对促销时间', warning:false};
  const priority = ['MISMATCH', 'UNCONFIRMED', 'MATCH', 'NOT_PROVIDED'] as const;
  const seen = new Set<string>();
  const issues: {label: string; count: number}[] = [];
  let skipped = 0;
  for (const status of priority) {
    const before = seen.size;
    for (const group of groups) {
      if (group.status === status) for (const code of group.codes) seen.add(code);
    }
    if (status === 'NOT_PROVIDED') skipped = seen.size - before;
    else if (seen.size > before && status !== 'MATCH') issues.push({label:periodLabels[status], count:seen.size - before});
  }
  if (skipped === seen.size) return {summary:'未填写预期促销时间，已跳过 ' + skipped + ' 款', warning:false};
  const label = '促销时间' + (issues[0]?.label ?? '一致');
  const summary = issues.length ? '促销时间' + issues.map(item => item.label + ' ' + item.count + ' 款').join('，') :
    label + (skipped ? ' ' : ' · ') + (seen.size-skipped) + ' 款';
  return {label, warning:issues.length > 0, summary:summary + (skipped ? '，未填写已跳过 ' + skipped + ' 款' : '')};
}

function PeriodEvidence({review}: {review: BrowserReview}) {
  const groups = review.period_check;
  if (!groups?.length) return null;
  return <>
    <p>原表促销生效时间按北京时间核对。未写年份时按活动开始年（{review.activity.start.slice(0,4)} 年）计算。</p>
    <ul className="anf-review-peers" aria-label="原表促销生效时间">
      {groups.map(group => {
        const value = group.value || '未填写';
        return <li key={group.value} className={group.status === 'MISMATCH' || group.status === 'UNCONFIRMED' ? 'anf-review-match' : undefined}>
          <div>原表 {value}{group.status !== 'NOT_PROVIDED' &&
            <strong className={group.status !== 'MATCH' ? 'anf-review-pending' : undefined}> · {periodLabels[group.status]}</strong>}</div>
          <ProductCodes label="参与商品" context={value} items={group.codes} unit="款"/>
        </li>;
      })}
    </ul>
  </>;
}

export function JobResult({job}: {job: Job}) {
  if (job.status !== 'COMPLETED' || !job.result) return null;
  const {sheets, review} = job.result;
  const changed = sheets.filter(sheet => sheet.status === 'MISMATCH');
  const period = periodConclusion(review?.period_check);
  return <section aria-label="商品核对结果" className="anf-browser-result">
    <PromotionVerdict review={review}/>
    {period && <strong className={period.warning ? 'anf-review-risk' : undefined}>{period.summary}</strong>}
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
        <p>本次仅核对商品编号。请在 Pioneer 核对同期活动、展示标签和优惠规则。</p>}
      {review?.activity.sub_type
        ? <p>本次未核验展示标签有效期和购物车实际优惠。</p>
        : <p className="anf-review-pending">优惠券能否叠加待核实，请核对 Pioneer 活动规则。</p>}
      <p>活动去重后 {sheets[0].backend_unique_count} 件商品</p>
      {sheets.map(sheet => <p key={sheet.sheet_name}>
        <strong>{sheet.sheet_name}</strong> · 本次范围去重后 {sheet.file_unique_count} 件，与活动相同 {sheet.matched_count} 件
      </p>)}
    </details>
  </section>;
}

function PromotionDetails({promotion, review, pair}: {promotion: Promotion; review: BrowserReview; pair?: string}) {
  const {id, phase, offer, start, end} = promotion;
  const type = offerName(review, promotion) ?? (promotion.sub_type ? '优惠类型待核实' : '优惠');
  return <div className="anf-review-promotion">
    <div><strong>{id}</strong> · {pair || '本次活动'} · {phase || '状态待核实'}</div>
    <div>{type} · {offer || '优惠条件待核实'}</div>
    <div>Pioneer 活动时间 {start} 至 {end}</div>
  </div>;
}

function ReviewEvidence({review}: {review: BrowserReview}) {
  const {activity, list_total, overlaps, elapsed_ms, checked_at, duplicate_check: check} = review;
  const matches = new Map(check?.matches.map(match => [match.id, match]));
  const pending = check?.pending_ids ?? [];
  const duration = elapsed_ms < 1000 ? elapsed_ms + ' 毫秒' : elapsed_ms / 1000 + ' 秒';
  const peers = matches.size ? [...overlaps].sort((a, b) => Number(matches.has(b.id)) - Number(matches.has(a.id))) : overlaps;
  return <>
    {checked_at ? <>
      <p>核对时间（北京时间）{checked_at} · 同店{crossPromotionScope(review) ?? '同类优惠'}，含未开始的活动</p>
      <PromotionDetails promotion={activity} review={review}/>
    </> : <p>{activity.id} · 活动时间（北京时间）{activity.start} 至 {activity.end}</p>}
    <PeriodEvidence review={review}/>
    <p>展示标签 {activity.label.trim() || '未填写'}{activity.all_products && ' · 适用全部商品'}</p>
    {check ? <>
      {!checked_at && <p>本次仅核对同店同类优惠（含未开始的活动），未核对不同类型的优惠。</p>}
      {!!pending.length && !matches.size && !!overlaps.length && <p>已核实的同期活动没有共同商品。</p>}
      {pending.length > 0 && <p className="anf-review-pending">
        {pending.length} 个活动待核实（{pending.join('、')}），请在 Pioneer 核对活动状态和商品范围。</p>}
    </> : <>
      <p>本次仅核对当时生效的活动，未包含尚未开始的活动。请在 Pioneer 核对同期活动。</p>
      {!overlaps.length && <p>其他生效中的活动没有时间重叠。</p>}
    </>}
    {peers.length > 0 && <ul className="anf-review-peers">
      {peers.map(peer => {
        const match = matches.get(peer.id);
        return <li key={peer.id} className={match && 'anf-review-match'}>
          {checked_at ? <PromotionDetails promotion={peer} review={review} pair={match ? combination(review, peer) : '同期活动'}/> :
            <div><strong>{peer.id}</strong>{match && ' · 同类促销重复风险'} · {peer.start} 至 {peer.end}</div>}
          {match && <div className="anf-review-pending">重叠时段 {match.start} 至 {match.end}</div>}
          <div>{!match && '共同商品 ' + peer.shared_count + ' 件 · '}展示标签 {peer.label.trim() || '未填写'}
            {peer.same_label ? '（与目标相同）' : peer.label.trim() && activity.label.trim() ? '（与目标不同）' : ''}
            {peer.all_products && ' · 适用全部商品'}</div>
          {match && <ProductCodes label="共同商品" context={peer.id} items={match.codes}/>}
        </li>;
      })}
    </ul>}
    {!activity.sub_type && <p className="anf-review-pending">
      {review.label_validity === 'UNCONFIRMED' && '展示标签的独立有效期待确认。'}
      {peers.some(peer => peer.rule_status === 'REVIEW_REQUIRED') &&
        '活动优惠能否叠加、实际结算优惠待确认。'}
    </p>}
    <p>活动列表共 {list_total} 项 · 采集与核验耗时 {duration}</p>
  </>;
}

function ProductCodes({label, items, context, unit='件'}: {label: string; items: string[]; context?: string; unit?: '件'|'款'}) {
  const name = context ? context + ' ' + label : label;
  return <details>
    <summary aria-label={name + ' ' + items.length + ' ' + unit + '，查看全部编号'}>{label} {items.length} {unit}</summary>
    <div className="anf-browser-codes" tabIndex={0} role="region" aria-label={name}>{items.join('\n')}</div>
  </details>;
}

function ResultNote({result}: {result: BrowserComparison}) {
  const {sheets, review} = result;
  const check = review?.duplicate_check;
  const notes: string[] = [];
  const period = periodConclusion(review?.period_check);
  if (period?.warning && promotionConclusion(review).tone !== 'neutral') notes.push(period.summary);
  if (review && crossPromotionScope(review) && check?.matches.length) notes.push(combinations(review));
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

// The list API deliberately omits product codes. Load conclusions only for visible rows.
const summaryReads = new Set<() => Promise<void>>();
let reading = 0;
function readNextSummary() {
  while (reading < 2 && summaryReads.size) {
    const read = summaryReads.values().next().value!;
    summaryReads.delete(read);
    reading++;
    void read().finally(() => { reading--; readNextSummary(); });
  }
}

export function HistoryItem({job, refresh, brandLabel, createdAt, linked=false}: {job: Job; linked?: boolean; brandLabel?: string; createdAt?: string; refresh: (receipt?: Job) => void}) {
  const [detail, setDetail] = useState<Job>();
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [unknown, setUnknown] = useState<'cancel'|'resume'>();
  const [notice, setNotice] = useState<{status: Job['status']; text: string}>();
  const active = useRef<AbortController | null>(null);
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!row.current || job.status !== 'COMPLETED' || job.result || detail ||
        typeof IntersectionObserver === 'undefined') return;
    const controller = new AbortController();
    const read = async () => {
      try {
        const fresh = await jobRequest(job.brand, 'get', job, controller.signal);
        if (!controller.signal.aborted && fresh.status === 'COMPLETED' && fresh.task_name === job.task_name &&
            fresh.total === job.total && fresh.execution_id === job.execution_id && fresh.result) setDetail(fresh);
      } catch { /* The explicit report action remains available after a failed read. */ }
    };
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting) || controller.signal.aborted) return;
      observer.disconnect();
      summaryReads.add(read);
      readNextSummary();
    });
    observer.observe(row.current);
    return () => { observer.disconnect(); summaryReads.delete(read); controller.abort(); };
  }, [job.brand, job.preparation_id, job.preview_sha256, job.status, job.execution_id, job.total, job.task_name, job.result, detail]);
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
        setNotice({status: current.status, text: '原任务仍未完成，请核实 Pioneer 登录和活动范围。'});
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
  return <li ref={row} className="dw-home-task-row anf-review-row">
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

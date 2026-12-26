import CopyMissingCodesButton from './CopyMissingCodesButton';
import DeadlineBadge from './DeadlineBadge';
import type {Activity, Result, ResultSheet} from './types';

const labels: Record<string, string> = {
  MATCH: '一致', MISMATCH: '有差异', NOT_PROVIDED: '未提供', UNCONFIRMED: '待核实',
  PASS: '通过', FAIL: '未通过', UNKNOWN: '待核实',
};
const label = (key: string) => Object.hasOwn(labels, key) ? labels[key] : key;

function readCodes(value: ResultSheet['missing_in_activity'], expected?: number) {
  const page = Array.isArray(value) ? undefined : value;
  const codes = Array.isArray(value) ? value : page?.items;
  const count = expected ?? page?.total ?? codes?.length;
  const truncated = page?.truncated || (page && page.total !== codes?.length) ||
    (count != null && Array.isArray(codes) && count !== codes.length);
  return {codes: Array.isArray(codes) ? codes : undefined, count, truncated};
}

function Deadline({activity}: {activity: Activity}) {
  return <>
    {activity.start && <span>开始时间（北京时间）{activity.start} · </span>}
    <DeadlineBadge end={activity.end} originalEnd={activity.original_end} timingEnd={activity.timing_end}
      deadlineStatus={activity.deadline_status}/>
  </>;
}

function CodeList({name, codes}: {name: string; codes?: string[]}) {
  if (!codes?.length) return null;
  return <details><summary>{name}（{codes.length} 个）</summary><pre>{codes.join('\n')}</pre></details>;
}

export default function ReviewResult({result, complete, retentionState}: {
  result: Result; complete: boolean; retentionState?: string;
}) {
  const review = result.review ?? result;
  const products = result.products;
  const sheets = result.sheets ?? products?.sheets;
  const activity = review.activity;
  const id = result.activity_id ?? activity?.id;
  const duplicate = review.duplicate_check;
  const ids = [...new Set([
    ...(activity?.deadline_status === 'UNCONFIRMED' && id ? [id] : []),
    ...review.overlaps?.flatMap(item => item.deadline_status === 'UNCONFIRMED' && item.id ? [item.id] : []) ?? [],
    ...review.unconfirmed_deadline_ids ?? [], ...duplicate?.unconfirmed_deadline_ids ?? [],
  ])];
  const uncertain = ids.length > 0 || review.deadline_review_status === 'UNCONFIRMED' ||
    activity?.deadline_status === 'UNCONFIRMED' || !!review.unconfirmed_deadline_count;
  const pending = duplicate?.pending_ids ?? [];
  const overlapCount = result.review_available === false ? undefined : review.overlaps?.length ?? review.overlap_count;
  const status = result.status ?? result.outcome;
  const pruned = retentionState === 'DETAIL_PRUNED';
  const conclusion = (value: string) => uncertain && ['MATCH','PASS'].includes(value) ? '待核实' : label(value);
  return <div className="af-result">
    <h3>核对结果 {id}</h3>
    {status && <p>原单结论 · {conclusion(status)}</p>}
    {result.review_available === false && <p>原单未提供档期与同期核对结果。</p>}
    {result.labels && <p>活动标签冲突 {result.labels.conflicts_total} 处
      {(!result.labels.complete || result.labels.truncated) && ' · 明细不完整'}</p>}
    {result.total != null && <p>活动商品 {result.total} 个 {review.checked_at && ' · 核对时间 ' + review.checked_at}</p>}
    {activity && result.review_available !== false && <>
      {activity.label && <p>活动标签 · {activity.label}</p>}
      <Deadline activity={activity}/>
    </>}
    {review.target_expired && <p className="af-warning">目标活动已过期</p>}
    {uncertain && <p className="af-warning">原表档期与同期重叠待核实
      {ids.length ? ' · 活动编号 ' + ids.join('、') : review.unconfirmed_deadline_count ? ' · ' + review.unconfirmed_deadline_count + ' 个活动' : ''}
    </p>}
    {review.period_check?.map((group, i) => <div key={i}>
      原表预期促销生效时间 · {group.value || '未提供'} · <strong>{conclusion(group.status)}</strong>
      {!pruned && <CodeList name="档期商品" codes={group.codes}/>}
    </div>)}
    {review.period_status_counts && <p>档期统计 · {Object.entries(review.period_status_counts)
      .map(([key, n]) => conclusion(key) + ' ' + n + ' 组').join(' / ')}</p>}
    {overlapCount != null && <p>同期重叠 · {overlapCount} 个活动
      {(uncertain || pending.length > 0 || !!review.pending_count) ? ' · 待核实' : overlapCount === 0 && complete ? ' · 无重叠' : ''}
      {review.match_count != null && ' · 商品重复 ' + review.match_count + ' 个活动'}
      {review.pending_count != null && ' · 待核实 ' + review.pending_count + ' 个活动'}
    </p>}
    {!!pending.length && <p className="af-warning">待核实活动编号 {pending.join('、')}</p>}
    {review.overlaps?.map((peer, i) => <div key={i}>
      {peer.id} {peer.label} · 共同商品 {peer.shared_count ?? '待核实'} · <Deadline activity={peer}/>
    </div>)}
    {!pruned && duplicate?.matches?.map(item => <CodeList key={item.id}
      name={item.id + ' 重复商品 · ' + item.start + ' 至 ' + item.end} codes={item.codes}/>)}
    {sheets?.map(sheet => {
      const missing = readCodes(sheet.missing_in_activity, sheet.missing_count);
      const extra = readCodes(sheet.extra_in_activity, sheet.extra_count);
      const truncated = result.truncated || sheet.truncated || missing.truncated || products?.truncated ||
        (!!products && products.sheets_total !== products.sheets.length);
      return <section className="af-sheet" key={sheet.sheet_name} aria-label={sheet.sheet_name}>
        <h4>{sheet.sheet_name} · {sheet.status === 'MATCH' ? '商品清单相符' : label(sheet.status)}</h4>
        <p>匹配 {sheet.matched_count ?? '—'} · 缺少 {missing.count ?? '—'} · 多出 {extra.count ?? '—'}
          {' · 原表重复 '}{sheet.file_duplicate_count ?? '—'}</p>
        {sheet.stage && <p>累计基准 {sheet.stage.baseline_sheet} · 基准商品 {sheet.stage.baseline_unique_count}
          {' · 新增 '}{sheet.stage.new_unique_count ?? sheet.stage.added_count ?? '—'}
          {sheet.stage.cumulative_unique_count != null && ' · 累计 ' + sheet.stage.cumulative_unique_count}</p>}
        <CopyMissingCodesButton sheetName={sheet.sheet_name} missingCodes={missing.codes ?? []} missingCount={missing.count}
          complete={complete && result.complete !== false && products?.complete !== false && sheet.complete !== false && !!missing.codes}
          truncated={truncated} retentionState={retentionState}/>
        {!pruned && <>
          <CodeList name="活动中缺少的商品" codes={missing.codes}/>
          <CodeList name="活动中多出的商品" codes={extra.codes}/>
          <CodeList name="缺少的基准商品" codes={sheet.stage?.missing_baseline}/>
          <CodeList name="缺少的新增商品" codes={sheet.stage?.missing_new}/>
        </>}
      </section>;
    })}
  </div>;
}

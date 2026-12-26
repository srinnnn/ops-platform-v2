import {useState} from 'react';
import {selectRapidoResult} from './api';
import type {StartReview} from './recovery';
import type {CouponItem, CouponReview, Task} from './types';

export const couponNotice = '将通过 Chrome 插件只读读取三星法绅商家后台优惠券详情与样式图，不修改商家配置。';

export default function RapidoCouponPanel({start}: {start: StartReview}) {
  const [text, setText] = useState('');
  const ids = [...new Set(text.split(/[\s,，、;；]+/).filter(Boolean))];
  const invalid = ids.some(id => !/^[A-Za-z0-9_-]{1,128}$/.test(id));
  const valid = !invalid && ids.length > 0 && ids.length <= 500;
  return <section className="rr-card">
    <h4>优惠券复查</h4>
    <p>{couponNotice}</p>
    <label>优惠券 ID（1 至 500 个）
      <textarea rows={5} value={text} onChange={event => setText(event.target.value)}
        placeholder="粘贴优惠券 ID，用空格、逗号或换行分隔"/>
    </label>
    {invalid ? <p role="alert">每个 ID 仅可包含字母、数字、下划线或短横线，最长 128 个字符。</p>
      : ids.length > 500 ? <p role="alert">去重后超过 500 个，请减少优惠券数量。</p>
      : <p>去重后共 {ids.length} 张，建单后清单将锁定。</p>}
    <button className="dw-button rr-primary" type="button" disabled={!valid}
      onClick={() => start({couponIds: ids})}>建单并读取优惠券</button>
  </section>;
}

function imageUrl(raw: unknown) {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return;
  const url = new URL(raw);
  if (url.origin === 'https://innoimage.innourl.cn' && !url.username && !url.password) return url.origin + url.pathname;
}

function FieldValue({value}: {value: unknown}) {
  if (value && typeof value === 'object' && 'items' in value && Array.isArray(value.items)) {
    return <>{value.items.map((item, index) => {
      const src = imageUrl(item?.url);
      const title = String(item?.caption || '优惠券样式图');
      return src ? <figure key={index}>
        <img src={src} alt={title} loading="lazy" referrerPolicy="no-referrer"/>
        <figcaption>{title}</figcaption>
      </figure> : <span key={index}>图片地址未通过校验，请核对商家后台。</span>;
    })}</>;
  }
  return <>{Array.isArray(value) ? value.join('、') : String(value ?? '') || '未填写'}</>;
}

type Decision = {status: CouponReview['status'] | ''; note: string};
type Save = (reviews: CouponReview[], finalize: boolean) => void;
function savedDecision(task: Task, item: CouponItem): Decision {
  const decision = task.reviews?.[item.key] ?? item;
  const status = decision.status;
  return {status: status === 'passed' || status === 'problem' ? status : '', note: decision.note ?? ''};
}

export function CouponReviewPanel({task, save}: {task: Task; save?: Save}) {
  const result = selectRapidoResult(task);
  const items = result?.records ?? [];
  const time = result?.timeReview;
  const [draft, setDraft] = useState(() => new Map(items.map(item => [item.key, savedDecision(task, item)])));
  const reviews: CouponReview[] = [];
  for (const [coupon_id, {status, note}] of draft) {
    if (status) reviews.push({coupon_id, status, note});
  }
  const ids = task.coupon_ids ?? [];
  const complete = ids.length > 0 && ids.length === items.length && ids.length === reviews.length &&
    new Set(ids).size === ids.length && ids.every(id => draft.get(id)?.status);
  return <section>
    {time && <dl className="rr-stats">{Object.entries({
      固定时段: time.fixedCount, 相对有效期: time.relativeCount, 时间重叠: time.overlapCount,
      端点相切: time.boundaryCount, 未发布: time.unpublishedCount, 时间待确认: time.pendingCount,
    }).map(([label, count]) => <div key={label}><dt>{label}</dt><dd>{count ?? '—'}</dd></div>)}</dl>}
    <p>商家主体为三星法绅，优惠券适用店铺和品牌需人工核实。</p>
    {items.map((item, index) => {
      const id = item.key;
      const {record} = item;
      const decision = draft.get(id)!;
      const update = (patch: Partial<Decision>) => setDraft(new Map(draft).set(id, {...decision, ...patch}));
      const window = time?.windows?.[index];
      const reminders = item.checks?.filter(check => check.status !== 'match') ?? [];
      return <details className="rr-coupon" key={id} open={index === 0}>
        <summary>{id} · {String(record.fields['优惠券名称'] || record.number || '优惠券')} · {
          decision.status === 'passed' ? '通过' : decision.status === 'problem' ? '有问题' : '待确认'}
          {reminders.length > 0 && ' · ' + reminders.length + ' 项规则提醒'}</summary>
        <p>{record.number}　{record.publicationStatus}　{window?.stage}　{window?.reason}</p>
        {record.warnings?.map((warning, i) => <p key={i}>{warning}</p>)}
        {reminders.map((check, i) => <p className="rr-warning" key={i}>规则提醒 · {check.field} 应为
          “{String(check.expected)}”，实际为“{String(check.actual || '未读到')}”。</p>)}
        <dl className="rr-facts">{Object.entries(record.fields).map(([name, value]) =>
          <div key={name}><dt>{name}</dt><dd><FieldValue value={value}/></dd></div>)}</dl>
        {save ? <fieldset className="rr-fields">
          <legend>确认优惠券 {id}</legend>
          <div className="rr-row">
            {(['passed', 'problem'] as const).map(status => <label key={status}>
              <input type="radio" name={'coupon-' + task.task_id + '-' + id} checked={decision.status === status}
                onChange={() => update({status})}/>{status === 'passed' ? '通过' : '有问题'}
            </label>)}
          </div>
          <label>备注<input type="text" maxLength={500} value={decision.note} onChange={event => update({note: event.target.value})}/></label>
        </fieldset> : decision.note && <p>备注　{decision.note}</p>}
      </details>;
    })}
    {save && <>
      <p>已确认 {reviews.length} / {ids.length} 张。全部确认后可定稿，定稿后无法修改。</p>
      <div className="rr-row">
        <button className="dw-button" type="button" disabled={!reviews.length} onClick={() => save(reviews, false)}>保存复核与备注</button>
        <button className="dw-button rr-primary" type="button" disabled={!complete}
          onClick={() => { if (complete) save(reviews, true); }}>确认定稿</button>
      </div>
    </>}
  </section>;
}

import {useState} from 'react';
import {channelNames, channels} from './constants';
import {formatMinorYuan} from './standard';
import type {ChannelResult, ResultRow, ReviewResult} from './types';

const labels = {PASS: '价格一致', FAIL: '价格不一致', NOT_LIVE: '未上架', INCOMPLETE: '待处理'};
const reasons: Record<string, string> = {
  NOT_FOUND: '未找到该款号，请核对店铺和款号。',
  NOT_LIVE: '未上架，请核对上架计划。',
  SKU_FIELDS_INCOMPLETE: '价格或规格信息不完整，请核对商品后台。',
  SHOP_IDENTITY_UNVERIFIED: '店铺身份待核对。',
  CHANNEL_NOT_READ: '渠道未读取，请核对登录状态。',
  CATALOGUE_INCOMPLETE: '商品目录未读全。',
  CAPTURE_EXPIRED: '采集资料已过期。',
  CODE_SCOPE_NOT_READ: '款号未查全。',
  DUPLICATE_SKU_EVIDENCE: '规格记录重复。',
};

function Badge({status}: {status: string}) {
  const key = Object.hasOwn(labels, status) ? status as keyof typeof labels : 'INCOMPLETE';
  return <span className="rituals-badge" data-state={key}>{labels[key]}</span>;
}

function money(value?: number | null) {
  return typeof value === 'number' && Number.isSafeInteger(value) ? '¥' + formatMinorYuan(value) : '—';
}

function channelStatus(detail: ChannelResult) {
  return detail.status === 'INCOMPLETE' && detail.reasons?.includes('NOT_LIVE') ? 'NOT_LIVE' : detail.status;
}

function hasUnlisted(row: ResultRow) {
  return Object.values(row.channels).some(detail =>
    channelStatus(detail) === 'NOT_LIVE' || detail.matches.some(match => match.status === 'NOT_LIVE'));
}

export default function RitualsResultView({result}: {result: ReviewResult}) {
  const [filter, setFilter] = useState('ALL');
  const rows = result.rows ?? [];
  const displayed = rows.filter(row => filter === 'ALL' || (filter === 'NOT_LIVE' ? hasUnlisted(row) : row.status === filter));
  const count = (status: 'PASS' | 'FAIL' | 'INCOMPLETE') =>
    result.counts?.[status] ?? (rows.length ? rows.filter(row => row.status === status).length : '—');
  return <section className="rituals-stack" aria-label="核验结果">
    <div className="rituals-line"><h4>核验结论</h4><Badge status={result.status}/></div>
    {(rows.length > 0 || result.counts || result.total != null) && <p>
      共 {result.total ?? rows.length} 款 · 一致 {count('PASS')} · 价格不一致 {count('FAIL')} · 待处理 {count('INCOMPLETE')}
    </p>}
    {rows.length > 0 && <>
      <div className="rituals-line">
        <label>按结论筛选 <select value={filter} onChange={event => setFilter(event.target.value)}>
          <option value="ALL">全部款号</option>
          {Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        <span role="status">显示 {displayed.length} 款</span>
      </div>
      <p className="rituals-muted">价格一致仅指售价与标准价相同。规格待核对，请比对商品名称和 SKU。</p>
      {displayed.map(row => <article className="rituals-card" key={row.code}>
        <div className="rituals-line"><strong>{row.code}　{row.name}</strong><Badge status={row.status}/></div>
        <p>标准价 {money(row.price_minor ?? row.standard_minor)}　规格 {row.specification || '待核对'}</p>
        {channels.map(channel => {
          const detail = row.channels[channel];
          if (!detail) return null;
          return <section className="rituals-channel" key={channel}>
            <div className="rituals-line"><strong>{channelNames[channel]}</strong><Badge status={channelStatus(detail)}/></div>
            {detail.reasons?.map(reason => <p key={reason} className="rituals-muted">
              {Object.hasOwn(reasons, reason) ? reasons[reason] : '资料不完整，请核对商品后台。'}
            </p>)}
            {detail.matches.map((match, i) => <div className="rituals-match" key={i}>
              <p>{match.product_title}　商品 {match.product_id} · SKU {match.sku_id}</p>
              <div className="rituals-line">
                <span>实际价 {money(match.actual_minor ?? match.price_minor)}</span>
                <span>差额 {money(match.difference_minor)}</span>
                <Badge status={match.status}/>
              </div>
            </div>)}
          </section>;
        })}
      </article>)}
    </>}
  </section>;
}

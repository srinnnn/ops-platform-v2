import {connectPioneer, shopFor, validId, checkStore} from './pioneer-api.mjs';
import {listPromotions} from './activity-list.mjs';
import {activityScope} from './activity-scope.mjs';
import {collectProducts} from './product-query.mjs';
import {resolveScheduledClose, isValidShanghaiOffsetTime, isValidShanghaiWallTime} from './deadline.mjs';

function candidate(row) {
  if (row.promotionType == null || row.subType === 'CARRIAGE_ACTIVITY' ||
      (row.subType === 'ITEM_ACTIVITY' && [6, 7].includes(row.promotionType))) return false;
  return (row.finalStatus === 20 && [1, 20].includes(row.status)) ||
    (row.status === 2 && [2, 6].includes(row.finalStatus));
}

function scanRow(row, shop) {
  return {
    id: row.bizId, shop, sub_type: row.subType, kind: row.promotionType,
    ...(typeof row.cusServiceId === 'string' && {cus_service_id: row.cusServiceId}),
    start: row.beginTime.slice(0, 19), end: row.endTime.slice(0, 19),
    status: row.status, final_status: row.finalStatus
  };
}

function describe(row, detail, deadline) {
  const info = detail.baseInfo;
  if (info.status !== row.status || info.promotionType !== row.promotionType || info.subType !== row.subType) {
    throw Error('活动状态或类型与列表不一致，请核对 Pioneer 活动。');
  }
  if (!isValidShanghaiWallTime(info.beginTime) || !isValidShanghaiWallTime(info.endTime) ||
      info.beginTime > info.endTime || !isValidShanghaiOffsetTime(info.lastModifyTime) ||
      typeof info.displayTag !== 'string' || typeof info.sharable !== 'boolean' ||
      typeof info.shareType !== 'string' || !info.shareType.trim()) {
    throw Error('活动时间、展示标签或叠加信息不完整，请核对活动详情。');
  }
  return {
    id: row.bizId, start: info.beginTime, end: deadline.effective_end ?? info.endTime,
    ...(typeof info.cusServiceId === 'string' && {cus_service_id: info.cusServiceId}),
    ...deadline, label: info.displayTag, sharable: info.sharable, shareType: info.shareType,
    kind: info.promotionType, all_products: detail.baseLimit.limitAll
  };
}

async function snapshot({shop, api, activityId, signal, checkedAt}) {
  const rows = await listPromotions({shop, api, signal});
  const selected = rows.find(row => row.bizId === activityId);
  if (!selected || !candidate(selected)) throw Error('请核对目标活动编号、商品优惠类型和活动状态。');
  const scan = rows.map(row => scanRow(row, shop));
  const byId = new Map(scan.map(item => [item.id, item]));
  const details = [];

  async function inspect(row, target) {
    signal?.throwIfAborted();
    const detail = await api.detail(row.bizId, signal);
    signal?.throwIfAborted();
    checkStore(detail, shop);
    const info = detail.baseInfo;
    const deadline = resolveScheduledClose(row, info);
    const item = byId.get(row.bizId);
    // A detail ID can populate the scan, but cannot prove the list supplied it.
    if (row.cusServiceId == null || info.cusServiceId == null) {
      Object.assign(deadline, {
        deadline_status: 'UNCONFIRMED', reason: 'ID_MISMATCH', effective_end: null, timing_end: null
      });
    }
    if (row.cusServiceId == null && typeof info.cusServiceId === 'string') {
      item.cus_service_id = info.cusServiceId;
    }
    Object.assign(item, deadline, {end: deadline.effective_end ?? item.end});
    // Compare the original evidence too, even if both readings remain unconfirmed.
    details.push([info.bizId, info.cusServiceId, info.beginTime, info.endTime, info.timingEndTime,
      info.lastModifyTime, info.status, info.promotionType, info.subType, info.extensionInfo,
      detail.baseLimit, detail.preferentialLimit?.rules]);
    if (deadline.effective_end !== null) {
      if (item.end < checkedAt || (row.status === 2 && row.finalStatus !== (item.start <= checkedAt ? 6 : 2))) {
        return null;
      }
      if (target?.effective_end && item.end < target.start) return null;
    }
    const activity = describe(row, detail, deadline);
    const scope = activityScope(detail, shop, !!target);
    return {activity, scope};
  }

  const main = await inspect(selected);
  if (!main) throw Error('目标活动已过期或状态与有效期不符，请核对活动时间。');
  const peers = [];
  for (const row of rows) {
    if (row === selected || !candidate(row)) continue;
    // Only an established target cutoff can exclude a later start before reading details.
    if (main.activity.effective_end && row.beginTime.slice(0, 19) > main.activity.effective_end) continue;
    const peer = await inspect(row, main.activity);
    if (peer) peers.push(peer);
  }
  return {main, peers, scan, stamp: JSON.stringify([rows, details, main, peers, scan])};
}

const bytes = value => new TextEncoder().encode(JSON.stringify(value)).length;
const limit = 4 * 1024 * 1024;

export async function collectReview({brand, activityId, signal, onProgress, api, now = Date.now}) {
  const shop = shopFor(brand);
  if (!validId(activityId)) throw Error('请核对活动编号。');
  signal?.throwIfAborted();
  const started = now();
  const checkedAt = new Date(started + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
  api ??= await connectPioneer(shop, signal);
  const context = {api, shop, signal, activityId, checkedAt};
  const initial = await snapshot(context);
  const products = await collectProducts({shop, conditionRoot: initial.main.scope, api, signal, onProgress});
  const evidence = {
    target: initial.main.activity, peers: [], scan: initial.scan, list_total: initial.scan.length,
    checked_at: checkedAt, elapsed_ms: 0
  };
  const result = {brand, shop_id: shop, activity_id: activityId, ...products, evidence};
  const tooLarge = () => Error('活动数据超过 4 MB，无法完整回传，请核对商品及活动范围。');
  let remaining = limit - bytes(result);
  if (remaining < 0) throw tooLarge();

  const cache = new Map();
  const codes = capture => capture.pages.flatMap(page => page.codes);
  cache.set(JSON.stringify(initial.main.scope), codes(products));
  for (const {activity, scope} of initial.peers) {
    signal?.throwIfAborted();
    const peer = {...activity};
    if (scope) {
      const key = JSON.stringify(scope);
      if (!cache.has(key)) cache.set(key, codes(await collectProducts({shop, conditionRoot: scope, api, signal})));
      peer.codes = cache.get(key);
    }
    remaining -= bytes(peer) + (evidence.peers.length ? 1 : 0);
    if (remaining < 0) throw tooLarge();
    evidence.peers.push(peer);
  }
  const final = await snapshot(context);
  signal?.throwIfAborted();
  if (initial.stamp !== final.stamp) throw Error('采集期间活动或商品范围已变化，请按最新配置核对。');
  evidence.elapsed_ms = Math.max(0, now() - started);
  if (bytes(result) > limit) throw tooLarge();
  return result;
}

import {isValidShanghaiOffsetTime} from './deadline.mjs';
import {listUrl, validId} from './pioneer-api.mjs';

const subTypes = [
  'ITEM_ACTIVITY', 'BINDING_ACTIVITY', 'FULL_FREE_ACTIVITY', 'OPTIONALLY_ACTIVITY',
  'EXCHANGE_ACTIVITY', 'SINGLE_PRODUCT_ACTIVITY', 'CARRIAGE_ACTIVITY', 'LINEATION_ACTIVITY'
];

export async function listPromotions({shop, api, signal}) {
  if (!['ANF0S01', 'HCO0S01'].includes(shop)) throw Error('请核对店铺。');
  const rows = new Map();
  const size = 50;
  let total;
  for (let offset = 0; total === undefined || offset < total; offset += size) {
    signal?.throwIfAborted();
    const result = await api.request(listUrl, {
      i18nParam: {}, pageParam: {offset, size, sort: []},
      searchParam: {subTypes: [...subTypes], beginTime: {}, createTime: {}, endTime: {}, storeCodes: [shop]},
      tenantCode: 'ANF'
    }, signal);
    signal?.throwIfAborted();
    const data = result?.data;
    if (result?.success !== true || !Number.isSafeInteger(data?.total) || data.total < 0 ||
        !Array.isArray(data.content)) throw Error('无法读取活动列表，请检查 Pioneer 登录状态。');
    total ??= data.total;
    if (total !== data.total || data.content.length !== Math.min(size, total - offset)) {
      throw Error('活动总数已变化或分页不完整，请核对列表。');
    }
    for (const row of data.content) {
      const {bizId, cusServiceId, beginTime, endTime, timingEndTime, limitStoreCodes,
        subType, promotionType, status, finalStatus} = row ?? {};
      if (!Array.isArray(limitStoreCodes) || limitStoreCodes.length !== 1 || limitStoreCodes[0] !== shop) {
        throw Error('活动列表含其他店铺，请核对品牌。');
      }
      if (!validId(bizId) || rows.has(bizId)) throw Error('活动编号无效或重复，请核对列表。');
      if (!isValidShanghaiOffsetTime(beginTime) || !isValidShanghaiOffsetTime(endTime) ||
          beginTime > endTime || !subTypes.includes(subType) ||
          [status, finalStatus].some(value => value != null && !Number.isSafeInteger(value))) {
        throw Error('活动时间、类型或状态异常，请检查 Pioneer 列表。');
      }
      rows.set(bizId, {bizId, cusServiceId, beginTime, endTime, timingEndTime, subType,
        promotionType: Number.isSafeInteger(promotionType) && promotionType >= 0 ? promotionType : null,
        status: status ?? null, finalStatus: finalStatus ?? null});
    }
  }
  return [...rows.values()].sort((a, b) => a.bizId.localeCompare(b.bizId));
}

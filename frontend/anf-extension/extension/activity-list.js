'use strict';

globalThis.listPromotions = async ({shop, request, signal, activityId}) => {
  const endpoint = 'https://unexapi.baozun.com/promotion-engine-operation/promotion/list';
  const size = 50;
  const types = [
    'ITEM_ACTIVITY', 'BINDING_ACTIVITY', 'FULL_FREE_ACTIVITY', 'OPTIONALLY_ACTIVITY',
    'EXCHANGE_ACTIVITY', 'SINGLE_PRODUCT_ACTIVITY', 'CARRIAGE_ACTIVITY', 'LINEATION_ACTIVITY'
  ];
  if (!['ANF0S01', 'HCO0S01'].includes(shop)) throw new Error('无法确认目标店铺，请核对品牌。');

  function validTime(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \+0800$/.test(value)) return false;
    const iso = value.slice(0, 19).replace(' ', 'T') + '.000Z';
    const date = new Date(iso);
    return Number.isFinite(date.getTime()) && date.toISOString() === iso;
  }

  const promotions = [];
  const ids = new Set();
  let total;
  for (let offset = 0; total === undefined || offset < total; offset += size) {
    signal?.throwIfAborted();
    const result = await request(endpoint, {
      i18nParam: {}, pageParam: {offset, size, sort: []},
      searchParam: {
        subTypes: [...types], beginTime: {}, createTime: {}, endTime: {}, storeCodes: [shop]
      },
      tenantCode: 'ANF'
    }, signal);
    signal?.throwIfAborted();
    const data = result?.data;
    if (result?.success !== true || !Number.isSafeInteger(data?.total) || data.total < 0 ||
        !Array.isArray(data.content)) {
      throw new Error('先锋未返回有效的活动列表，请确认登录和店铺权限。');
    }
    total ??= data.total;
    if (data.total !== total || data.content.length !== Math.min(size, total - offset)) {
      throw new Error('活动总数变化或活动列表不完整，请重新核对。');
    }
    for (const row of data.content) {
      const {bizId, beginTime, endTime, status, runningState, finalStatus, limitStoreCodes, subType} = row ?? {};
      if (!Array.isArray(limitStoreCodes) || limitStoreCodes.length !== 1 || limitStoreCodes[0] !== shop) {
        throw new Error('活动所属店铺与本次复查不一致，请核对活动范围。');
      }
      if (typeof bizId !== 'string' || !/^P[0-9]{1,79}$/.test(bizId) || ids.has(bizId)) {
        throw new Error('活动编号缺失或重复，请重新核对活动列表。');
      }
      const other = !!activityId && bizId !== activityId;
      const validStatus = value => Number.isSafeInteger(value) || (other && value == null);
      if (!validTime(beginTime) || !validTime(endTime) || beginTime > endTime ||
          !validStatus(status) || !validStatus(finalStatus) ||
          (typeof runningState !== 'boolean' && !(other && runningState == null)) || !types.includes(subType)) {
        throw new Error('无法确认活动有效期、状态或类型，请核对先锋中的活动详情。');
      }
      ids.add(bizId);
      // Missing type is evidence of an incomplete check, not a different promotion.
      const promotionType = Number.isSafeInteger(row.promotionType) && row.promotionType >= 0
        ? row.promotionType : null;
      promotions.push({bizId, beginTime, endTime, status:status ?? null, runningState,
        finalStatus:runningState == null ? null : finalStatus ?? null,
        limitStoreCodes: [shop], subType, promotionType});
    }
  }
  return promotions;
};

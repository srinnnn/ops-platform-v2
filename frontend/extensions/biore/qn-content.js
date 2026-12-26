(() => {
  const {install, request, requireValue: check} = biorePage;
  const identity = {origin: 'https://qn.taobao.com', shop: '碧柔官方旗舰店'};
  const base = 'https://shell.mkt.taobao.com/';

  function identifier(value) {
    check((typeof value === 'string' || Number.isSafeInteger(value)) && /^\d{5,30}$/.test(value));
    return String(value);
  }

  function money(value) {
    check(typeof value === 'string' && /^\d{1,12}(?:\.\d{1,2})?$/.test(value));
    return value;
  }

  function time(value) {
    check(Number.isSafeInteger(value) && value > 0 && Number.isFinite(new Date(value).getTime()));
    return new Date(value).toISOString();
  }

  function text(value) {
    check(typeof value === 'string');
    return value.slice(0, 300);
  }

  function coupon(row) {
    const id = identifier(row.feature?.activityId);
    check(identifier(row.templateCode) === id && row.couponType === 1 && row.subType === 0 &&
      row.feature.toolId === '86244001' && row.feature.participateRange === '1' &&
      row.feature.calculateLevel === '2' && row.effectiveTimeMode === 'FIXED_START_END_TIME' &&
      row.timeMode === '0' && ['APPLING', 'FINISH'].includes(row.statusDesc?.value));
    check(Number.isSafeInteger(row.totalCount) && Number.isSafeInteger(row.applyCount) &&
      row.applyCount >= 0 && row.totalCount >= row.applyCount &&
      row.spreadEndTime >= row.spreadStartTime && row.endTime > row.startTime);
    return {
      coupon_id: id, amount: money(row.amountYuan), threshold: money(row.startFeeYuan),
      claimed: row.applyCount, total: row.totalCount, status: text(row.statusDesc.label),
      claim_start: time(row.spreadStartTime), claim_end: time(row.spreadEndTime),
      use_start: time(row.startTime), use_end: time(row.endTime)
    };
  }

  function gift(row) {
    check(row.endTime > row.startTime && Number.isSafeInteger(row.promotionLevel));
    return {
      activity_id: identifier(row.activityId), name: text(row.name), start: time(row.startTime),
      end: time(row.endTime), level: row.promotionLevel, promotion: text(row.promotionName),
      status: text(row.statusDesc?.label)
    };
  }

  function discounts(rows) {
    if (rows === null) return [];
    check(Array.isArray(rows) && rows.length <= 100);
    return rows.map(row => {
      check(typeof row.active === 'boolean' && typeof row.addition === 'boolean');
      return {
        title: text(row.title), name: text(row.discountName), description: text(row.desc),
        amount: money(row.discountYuan), active: row.active, addition: row.addition
      };
    });
  }

  function prices(model, itemId) {
    check(identifier(model.itemId) === itemId && model.canShow === true && model.skuPresent === true &&
      Array.isArray(model.promotionSkuInfos) && model.promotionSkuInfos.length > 0 &&
      model.promotionSkuInfos.length <= 2000);
    const skus = model.promotionSkuInfos.map(row => ({
      sku_id: identifier(row.skuId), title: text(row.skuTitle ?? ''),
      origin_price: money(row.skuOriginPrice), activity_price: money(row.actPrice),
      price: money(row.currentCommonPredictPrice),
      discounts: discounts(row.currentPromotionDiscountDetails),
      extra_discounts: discounts(row.extCurrentPromotionDiscountDetails)
    }));
    check(new Set(skus.map(row => row.sku_id)).size === skus.length);
    return {item_id: itemId, skus};
  }

  async function query(path, body) {
    const result = await request(base + path, body);
    check(result.success === true && result.model, 'READ_FAILED');
    if (result.model.shopName != null) check(result.model.shopName === identity.shop, 'WRONG_SHOP');
    return result.model;
  }

  install(identity, async ({action, itemId, page}) => {
    check(['qn.coupons', 'qn.gifts', 'qn.price'].includes(action), 'INVALID_QUERY');
    if (action !== 'qn.gifts')
      check(typeof itemId === 'string' && /^\d{5,30}$/.test(itemId), 'INVALID_QUERY');
    if (action === 'qn.price') return prices(await query('oneclick/getSkuList?itemId=' + itemId), itemId);

    check(Number.isSafeInteger(page) && page >= 1 && page <= 100, 'INVALID_QUERY');
    const coupons = action === 'qn.coupons';
    const model = coupons
      ? await query('coupon/getActivities', {tagList: null, itemIds: [itemId], curPage: page, pageSize: 10})
      : await query('unified/itemFreeGift/getActivities', {
          pageSize: 10, itemIdOrName: '', curPage: page, queryPageValid: true, promotionName: 'shopFreeSendGiftPart'
        });
    const {totalCount: total, totalPage, dataList} = model;
    const pages = Math.ceil(total / 10);
    check(Number.isSafeInteger(total) && total >= 0 && total <= 1000 && model.curPage === page &&
      model.pageSize === 10 && page <= Math.max(1, pages) && model.hasNextPage === (page < pages) &&
      (totalPage === pages || (!total && totalPage === 1)) &&
      Array.isArray(dataList) && dataList.length === Math.min(10, total - (page - 1) * 10));
    const rows = dataList.map(coupons ? coupon : gift);
    check(new Set(rows.map(row => row.coupon_id ?? row.activity_id)).size === rows.length);
    return {page, total, total_pages: totalPage, has_next: model.hasNextPage,
      ...(coupons ? {item_id: itemId, coupons: rows} : {activities: rows})};
  });
})();

'use strict';

globalThis.activityScope = ({brand, activityId, detail, allowAll = false} = {}) => {
  const shop = brand === 'HCO' ? 'HCO0S01' : brand === 'ANF' ? 'ANF0S01' : null;
  const info = detail?.baseInfo;
  const limit = detail?.baseLimit;
  if (!shop || detail?.tenantCode !== 'ANF' || typeof activityId !== 'string' ||
      !/^P[0-9]{1,79}$/.test(activityId) || info?.bizId !== activityId) {
    throw new Error('Pioneer 返回的品牌或活动编号不一致，请核对原任务。');
  }
  if (info.storeCode !== shop || !Array.isArray(limit?.stores) || limit.stores.length !== 1 ||
      limit.stores[0]?.storeCode !== shop || limit.storeCode !== shop || limit.limitStoreCode !== true) {
    throw new Error('无法确认活动仅适用当前店铺，请核对活动的店铺范围。');
  }

  const {beginTime: start, endTime: end, displayTag: label, sharable, shareType, lastModifyTime} = info;
  function validDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)) return false;
    const iso = value.replace(' ', 'T') + '.000Z';
    const date = new Date(iso);
    return Number.isFinite(date.getTime()) && date.toISOString() === iso;
  }
  if (!validDate(start) || !validDate(end) || start > end ||
      typeof lastModifyTime !== 'string' || !lastModifyTime.endsWith(' +0800') ||
      !validDate(lastModifyTime.slice(0, -6))) {
    throw Object.assign(new Error('无法确认活动有效期或修改时间，请检查 Pioneer 中的活动详情。'),
      {code:'UNKNOWN_PROMOTION_DETAILS'});
  }
  if (typeof label !== 'string' || typeof sharable !== 'boolean' ||
      typeof shareType !== 'string' || !shareType.trim()) {
    throw Object.assign(new Error('无法确认活动展示标签或叠加规则，请检查 Pioneer 中的活动详情。'),
      {code:'UNKNOWN_PROMOTION_DETAILS'});
  }

  const inactive = [
    'excludeSku', 'excludeSpu', 'excludePlatformSku', 'excludeCategory', 'excludeAttribute',
    'excludeLabel', 'limitProduct', 'limitAll', 'limitSpu', 'limitPlatformSku', 'limitAttribute',
    'limitLabel', 'limitPriceSchema'
  ];
  const lists = ['skus', 'spus', 'products', 'itemPools', 'platformSkus', 'labels', 'priceSchemas'];
  const allowed = new Set([...inactive, ...lists, 'limitCategory', 'categories', 'excludeItems',
    'stores', 'storeCode', 'limitStoreCode', 'uploadOssKey', 'catalogValue', 'fullSeniorAttributes',
    'limitAllMember', 'limitVisitor', 'limitAccount', 'limitArea', 'limitMobile', 'orgs', 'channels',
    'memberGrades', 'bizTags', 'userTags', 'limitBuy', 'displayRange', 'platforms', 'deliveryHouse',
    'deliveryStores']);
  const empty = list => Array.isArray(list) && list.length === 0;
  function parseSetting(raw) {
    if (typeof raw !== 'string') return null;
    try { return JSON.parse(raw); } catch { return null; }
  }
  function noAdvancedFilter(filter, allowOmittedQuery = false) {
    if (filter?.conditionType !== '0' || !empty(filter.condiGroups)) return false;
    // The category selector may omit an empty query. Never allow an unknown field in its place.
    if (allowOmittedQuery && !Object.hasOwn(filter, 'queryInfo')) return Object.keys(filter).length === 2;
    return Object.keys(filter).length === 3 && filter.queryInfo !== null && typeof filter.queryInfo === 'object' &&
      !Array.isArray(filter.queryInfo) && Object.keys(filter.queryInfo).length === 0;
  }
  const exclusions = ['excludeBrandSkuCode', 'excludeExternalSkuCode', 'excludeOriginSpuCode', 'excludeSpuCode'];
  const selector = parseSetting(info.extensionInfo);
  if (allowAll && limit.limitAll === true) {
    const omittedOrEmpty = key => limit[key] === undefined || limit[key] === '';
    if (selector?.rangeType !== 'ALL' || selector.filterExcludeSpu !== false ||
        Object.keys(selector).length !== 2 || !Array.isArray(limit.displayRange) ||
        limit.displayRange.length !== 1 || limit.displayRange[0] !== 'all_product' ||
        !limit.excludeItems || Array.isArray(limit.excludeItems) || typeof limit.excludeItems !== 'object' ||
        Object.keys(limit.excludeItems).length || Object.keys(limit).some(key => !allowed.has(key)) ||
        limit.limitCategory !== false || inactive.some(key =>
          key !== 'limitAll' && limit[key] !== undefined && limit[key] !== false) ||
        [...lists,'categories'].some(key => limit[key] !== undefined && !empty(limit[key])) ||
        !omittedOrEmpty('uploadOssKey') || !omittedOrEmpty('catalogValue') ||
        (limit.fullSeniorAttributes !== undefined && !noAdvancedFilter(parseSetting(limit.fullSeniorAttributes)))) {
      throw Object.assign(new Error('请核对全店优惠的商品范围及排除项。'), {code:'UNKNOWN_PRODUCT_SCOPE'});
    }
    return null;
  }
  if (!Array.isArray(limit.displayRange) || limit.displayRange.length !== 1 ||
      limit.displayRange[0] !== 'specify_category' || selector?.rangeType !== 'SELECTOR' ||
      selector.showExcludeFilter !== false || selector.filterExcludeSpu !== false ||
      !empty(selector.selectedExcludeSpuCode) || exclusions.some(key => !empty(selector[key])) ||
      Object.keys(selector).length !== exclusions.length + 4) {
    throw Object.assign(new Error('无法确认活动仅按分类选择且未排除商品，请核对 Pioneer 的活动商品范围及已排除商品。'), {code:'UNKNOWN_PRODUCT_SCOPE'});
  }
  if (limit.limitCategory !== true || inactive.some(key => limit[key] !== false) ||
      lists.some(key => !empty(limit[key])) || limit.uploadOssKey !== '' || limit.catalogValue !== '' ||
      !noAdvancedFilter(parseSetting(limit.fullSeniorAttributes), true) || Object.keys(limit).some(key => !allowed.has(key)) ||
      exclusions.some(key => !empty(limit.excludeItems?.[key])) ||
      Object.keys(limit.excludeItems).length !== exclusions.length) {
    throw Object.assign(new Error('活动包含排除商品、其他筛选条件或范围信息不完整，无法仅按分类核对。请检查活动商品范围。'), {code:'UNKNOWN_PRODUCT_SCOPE'});
  }

  const codes = Array.isArray(limit.categories) ? limit.categories.map(item => item?.categoryCode) : [];
  if (!codes.length || codes.some(code => typeof code !== 'string' || !/^[a-f0-9]{24}$/i.test(code)) ||
      new Set(codes.map(code => code.toLowerCase())).size !== codes.length) {
    throw Object.assign(new Error('活动商品分类缺失、重复或编码无效，请检查分类设置。'), {code:'UNKNOWN_PRODUCT_SCOPE'});
  }
  const conditionRoot = {operator: 'OR', conditions: [
    {operator: 'AND', conditions: [
      {operator: 'AND', conditions: [
        {fqRule: 'IN', key: 'categoryList.code', value: codes.join('|')}
      ]}
    ]}
  ]};

  const activity = {id: activityId, start, end, label, sharable, shareType};
  const stamp = JSON.stringify({shop, lastModifyTime, activity, conditionRoot});
  return {shop, conditionRoot, stamp, activity};
};

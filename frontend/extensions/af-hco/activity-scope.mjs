import {checkStore} from './pioneer-api.mjs';

const disabled = [
  'excludeSku', 'excludeSpu', 'excludePlatformSku', 'excludeCategory', 'excludeAttribute',
  'excludeLabel', 'limitProduct', 'limitSpu', 'limitPlatformSku', 'limitAttribute',
  'limitLabel', 'limitPriceSchema'
];
const unusedLists = ['skus', 'spus', 'products', 'itemPools', 'platformSkus', 'labels', 'priceSchemas'];
const allowed = new Set([...disabled, ...unusedLists, 'limitAll', 'limitCategory', 'categories',
  'excludeItems', 'stores', 'storeCode', 'limitStoreCode', 'uploadOssKey', 'catalogValue',
  'fullSeniorAttributes', 'limitAllMember', 'limitVisitor', 'limitAccount', 'limitArea',
  'limitMobile', 'orgs', 'channels', 'memberGrades', 'bizTags', 'userTags', 'limitBuy',
  'displayRange', 'platforms', 'deliveryHouse', 'deliveryStores']);
const exclusions = ['excludeBrandSkuCode', 'excludeExternalSkuCode', 'excludeOriginSpuCode', 'excludeSpuCode'];
const empty = value => Array.isArray(value) && value.length === 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function invalid() {
  throw Object.assign(Error('无法确认商品范围，请核对分类、筛选条件及排除商品。'), {code: 'UNKNOWN_PRODUCT_SCOPE'});
}

function setting(raw) {
  if (typeof raw !== 'string') invalid();
  try { return JSON.parse(raw); } catch { invalid(); }
}

function checkFilters(limit) {
  if (Object.keys(limit).some(key => !allowed.has(key)) ||
      disabled.some(key => key in limit && limit[key] !== false) ||
      unusedLists.some(key => key in limit && !empty(limit[key])) ||
      ['uploadOssKey', 'catalogValue'].some(key => key in limit && limit[key] !== '') ||
      !record(limit.excludeItems) || Object.entries(limit.excludeItems).some(
        ([key, value]) => !exclusions.includes(key) || !empty(value))) invalid();
  if ('fullSeniorAttributes' in limit) {
    const filter = setting(limit.fullSeniorAttributes);
    if (filter?.conditionType !== '0' || !empty(filter.condiGroups) ||
        Object.keys(filter).some(key => !['conditionType', 'condiGroups', 'queryInfo'].includes(key)) ||
        ('queryInfo' in filter && (!record(filter.queryInfo) || Object.keys(filter.queryInfo).length))) invalid();
  }
}

export function activityScope(detail, shop, allowAll = false) {
  checkStore(detail, shop);
  const {baseInfo, baseLimit: limit} = detail;
  checkFilters(limit);
  const selector = setting(baseInfo.extensionInfo);
  if (!Array.isArray(limit.displayRange) || limit.displayRange.length !== 1 ||
      selector?.filterExcludeSpu !== false) invalid();
  if (allowAll && limit.limitAll === true) {
    if (selector.rangeType !== 'ALL' || Object.keys(selector).length !== 2 ||
        limit.displayRange[0] !== 'all_product' || limit.limitCategory !== false ||
        ('categories' in limit && !empty(limit.categories))) invalid();
    return null;
  }
  if (limit.limitAll !== false || limit.limitCategory !== true ||
      limit.displayRange[0] !== 'specify_category' || selector.rangeType !== 'SELECTOR' ||
      selector.showExcludeFilter !== false || !empty(selector.selectedExcludeSpuCode) ||
      exclusions.some(key => !empty(selector[key])) || Object.keys(selector).length !== exclusions.length + 4 ||
      !Array.isArray(limit.categories) || !limit.categories.length) invalid();

  const codes = limit.categories.map(item => {
    // A compact category has only categoryId. Never replace an invalid explicit code.
    if (!record(item)) invalid();
    if ('categoryCode' in item) {
      if (typeof item.categoryCode !== 'string' || !/^[a-f0-9]{24}$/i.test(item.categoryCode)) invalid();
      return item.categoryCode;
    }
    if (typeof item.categoryId !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(item.categoryId)) invalid();
    return item.categoryId;
  });
  if (new Set(codes.map(code => code.toLowerCase())).size !== codes.length) invalid();
  return {operator: 'OR', conditions: [
    {operator: 'AND', conditions: [
      {operator: 'AND', conditions: [{fqRule: 'IN', key: 'categoryList.code', value: codes.join('|')}]}
    ]}
  ]};
}

import {test} from 'node:test';
import assert from 'node:assert/strict';
import './extension/activity-scope.js';

const {activityScope} = globalThis;
const ids = ['f', '0', '3', 'a'].map(c => c.repeat(24));

function sample(brand = 'HCO') {
  const storeCode = brand + '0S01';
  return {brand, activityId: 'P701', detail: {
    tenantCode: 'ANF',
    baseInfo: {
      storeCode, bizId: 'P701', beginTime: '2028-02-28 00:00:00', endTime: '2028-02-29 23:59:59',
      lastModifyTime: '2028-02-01 11:02:03 +0800', displayTag: '示例活动', sharable: true, shareType: 'PRICE',
      extensionInfo: JSON.stringify({rangeType: 'SELECTOR', excludeBrandSkuCode: [], excludeOriginSpuCode: [],
        excludeSpuCode: [], excludeExternalSkuCode: [], selectedExcludeSpuCode: [],
        showExcludeFilter: false, filterExcludeSpu: false})
    },
    baseLimit: {
      storeCode, stores: [{storeCode}], limitStoreCode: true, limitCategory: true,
      categories: ids.map(categoryCode => ({categoryCode})),
      limitAllMember: false, limitVisitor: true, excludeSku: false, excludeSpu: false,
      limitProduct: false, excludePlatformSku: false, excludeCategory: false, limitAll: false,
      limitSpu: false, limitAccount: true, limitArea: false, limitMobile: false, limitPlatformSku: false,
      limitAttribute: false, excludeAttribute: false, limitLabel: false, excludeLabel: false,
      limitPriceSchema: false, skus: [], spus: [], products: [], orgs: [], channels: [], memberGrades: [],
      bizTags: [], userTags: [], limitBuy: [{}, {}], uploadOssKey: '', displayRange: ['specify_category'], itemPools: [],
      platformSkus: [], catalogValue: '', labels: [], platforms: [], deliveryHouse: 'ABC',
      deliveryStores: [], priceSchemas: [],
      fullSeniorAttributes: '{"queryInfo": {}, "condiGroups": [], "conditionType": "0"}',
      excludeItems: {excludeBrandSkuCode: [], excludeExternalSkuCode: [], excludeOriginSpuCode: [], excludeSpuCode: []}
    }
  }};
}

for (const brand of ['ANF', 'HCO']) test(brand + ' 指定分类可省略空查询，保留筛选与排除保护', () => {
  const input = sample(brand);
  const original = activityScope(input);
  const limit = input.detail.baseLimit;
  const filter = {condiGroups: [], conditionType: '0'};
  limit.fullSeniorAttributes = JSON.stringify(filter);
  assert.deepEqual(activityScope(input), original);
  assert.deepEqual(activityScope({...input, allowAll:true}), original);
  for (const extra of [{other:[]}, {queryInfo:null}, {queryInfo:[]}, {queryInfo:{name:'x'}},
    {condiGroups:[{}]}, {conditionType:'1'}, {condiGroups:undefined}, {conditionType:undefined}]) {
    limit.fullSeniorAttributes = JSON.stringify({...filter,...extra});
    assert.throws(() => activityScope(input), {code:'UNKNOWN_PRODUCT_SCOPE'});
  }
  limit.fullSeniorAttributes = JSON.stringify(filter);
  limit.excludeItems.excludeSpuCode = ['KIC_1'];
  assert.throws(() => activityScope(input), {code:'UNKNOWN_PRODUCT_SCOPE'});
  limit.excludeItems.excludeSpuCode = [];
  limit.limitLabel = true;
  assert.throws(() => activityScope(input), {code:'UNKNOWN_PRODUCT_SCOPE'});
});

for (const brand of ['ANF', 'HCO']) test(brand + ' 仅查询目标店铺，保留原始分类顺序和活动字段', () => {
  const input = sample(brand);
  const before = structuredClone(input);
  const {shop, conditionRoot, activity} = activityScope(input);
  assert.equal(shop, brand + '0S01');
  assert.deepEqual(activity, {id: 'P701', start: '2028-02-28 00:00:00', end: '2028-02-29 23:59:59',
    label: '示例活动', sharable: true, shareType: 'PRICE'});
  assert.deepEqual(conditionRoot, {operator: 'OR', conditions: [
    {operator: 'AND', conditions: [
      {operator: 'AND', conditions: [{fqRule: 'IN', key: 'categoryList.code', value: ids.join('|')}]}
    ]}
  ]});
  assert.deepEqual(input, before);
});

test('拒绝租户、活动、品牌或店铺不一致，多店铺和全店铺', () => {
  for (const update of [
    j => { j.brand = 'OTHER'; }, j => { j.brand = 'ANF'; }, j => { j.detail.tenantCode = 'OTHER'; },
    j => { j.activityId = 'P77'; }, j => { j.activityId = j.detail.baseInfo.bizId = 'abc'; },
    j => { j.detail.baseInfo.storeCode = 'OTHER'; }, j => { j.detail.baseLimit.storeCode = 'OTHER'; },
    j => { j.detail.baseLimit.stores[0].storeCode = 'OTHER'; }, j => { j.detail.baseLimit.stores = []; },
    j => { j.detail.baseLimit.stores.push({storeCode: 'ANF0S01'}); },
    j => { j.detail.baseLimit.limitStoreCode = false; }, j => { delete j.detail.baseLimit; }
  ]) {
    const input = sample();
    update(input);
    assert.throws(() => activityScope(input), /品牌|店铺/);
  }
});

test('店铺活动编号不匹配时使用 Pioneer 的原名提示', () => {
  const input = sample();
  input.detail.baseInfo.bizId = 'P702';
  assert.throws(() => activityScope(input), /Pioneer .*活动编号/);
});

test('拒绝空、异常、重复或夹带分隔符的分类', () => {
  for (const categories of [null, [], [null], [{}], [ids[0], ids[0].toUpperCase()], ['X'.repeat(24)],
    ['1'.repeat(23)], [ids.join('|')], [123], [ids[0], '']]) {
    const input = sample();
    input.detail.baseLimit.categories = categories?.map(categoryCode => ({categoryCode}));
    assert.throws(() => activityScope(input), /分类/);
  }
});

test('排除开关、隐藏的排除列表和未知混合条件均不允许按分类采集', () => {
  const {detail: {baseLimit}} = sample();
  const rejected = overrides => {
    const input = sample();
    Object.assign(input.detail.baseLimit, overrides);
    assert.throws(() => activityScope(input), /商品范围/);
  };
  for (const [key, value] of Object.entries(baseLimit)) {
    if (value === false && !['limitAllMember', 'limitArea', 'limitMobile'].includes(key)) {
      rejected({[key]: true});
      rejected({[key]: undefined});
    }
  }
  for (const key of Object.keys(baseLimit.excludeItems)) {
    const partial = {...baseLimit.excludeItems};
    delete partial[key];
    rejected({excludeItems: partial});
    rejected({excludeItems: {...partial, [key]: ['sample']}});
  }
  for (const key of ['skus', 'spus', 'products', 'itemPools', 'platformSkus', 'labels', 'priceSchemas']) {
    rejected({[key]: [{}]});
  }
  for (const flags of [{excludeItems: null}, {excludeItems: {...baseLimit.excludeItems, another: []}},
    {limitCategory: false}, {limitCategory: 'true'}, {limitOther: true}, {uploadOssKey: 'x'}, {catalogValue: 'x'}]) {
    rejected(flags);
  }
  for (const fullSeniorAttributes of [null, '...', 'null', '{}', ...[
    {condiGroups: [{}]}, {queryInfo: {id: 'other'}}, {conditionType: '1'}, {unknown: true}
  ].map(extra => JSON.stringify({...JSON.parse(baseLimit.fullSeniorAttributes), ...extra}))]) {
    rejected({fullSeniorAttributes});
  }
});

test('即使主排除列表为空，也必须确认活动选择器没有排除项', () => {
  const input = sample();
  const info = input.detail.baseInfo;
  const selector = JSON.parse(info.extensionInfo);
  const reject = value => {
    info.extensionInfo = value;
    assert.throws(() => activityScope(input), /已排除商品/);
  };
  for (const raw of [undefined, null, selector, 'null', '[{}]', '{', '{}']) reject(raw);
  for (const [key, value] of Object.entries(selector)) {
    const partial = {...selector};
    delete partial[key];
    reject(JSON.stringify(partial));
    reject(JSON.stringify({...selector, [key]: Array.isArray(value) ? ['sample'] : value === false ? true : 'OTHER'}));
    reject(JSON.stringify({...selector, [key]: null}));
  }
  reject(JSON.stringify({...selector, unexpected: []}));
});

test('显示范围只允许指定分类，禁止缺省、混合或其他格式', () => {
  for (const displayRange of [undefined, null, 'specify_category', [], ['other'], ['specify_category', 'other']]) {
    const input = sample('ANF');
    input.detail.baseLimit.displayRange = displayRange;
    assert.throws(() => activityScope(input), /活动商品范围/);
  }
});

test('活动日期、版本和叠加信息必须可核实', () => {
  for (const change of [{beginTime: '2028-03-01 00:00:00'}, {endTime: '2028-02-30 00:00:00'},
    {endTime: '2028-02-29 24:00:00'}, {lastModifyTime: '2028-02-01 11:02:03'},
    {lastModifyTime: null}, {sharable: 'false'}, {displayTag: null}, {shareType: ''}]) {
    const input = sample();
    Object.assign(input.detail.baseInfo, change);
    assert.throws(() => activityScope(input), /有效期|叠加/);
  }
});

test('版本标识忽略输入对象键顺序，检测范围、修改时间、有效期、标签和叠加变化', () => {
  const input = sample();
  const {stamp} = activityScope(input);
  const {baseInfo, baseLimit} = input.detail;
  input.detail.baseInfo = Object.fromEntries(Object.entries(baseInfo).reverse());
  baseLimit.fullSeniorAttributes = '{"conditionType":"0","condiGroups":[],"queryInfo":{}}';
  assert.equal(activityScope(input).stamp, stamp);
  baseLimit.categories.reverse();
  assert.notEqual(activityScope(input).stamp, stamp);
  assert.notEqual(activityScope(sample('ANF')).stamp, stamp);
  for (const change of [{beginTime: '2028-02-27 00:00:00'}, {endTime: '2028-02-29 23:59:58'},
    {lastModifyTime: '2028-02-01 11:02:04 +0800'}, {displayTag: '调整'}, {sharable: false}, {shareType: 'OTHER'}]) {
    const changed = sample();
    Object.assign(changed.detail.baseInfo, change);
    assert.notEqual(activityScope(changed).stamp, stamp);
  }
});

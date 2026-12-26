import {productUrl} from './pioneer-api.mjs';
import {pageSize, verifyProducts} from './async-verify.mjs';

export function collectProducts({shop, conditionRoot, api, signal, onProgress}) {
  if (!['ANF0S01', 'HCO0S01'].includes(shop) || !conditionRoot?.conditions?.length) {
    throw Error('请核对店铺和活动商品范围。');
  }
  const scope = JSON.stringify(conditionRoot);
  return verifyProducts(async offset => {
    const result = await api.request(productUrl, {
      needTotalElements: true, offset, size: pageSize, businessCode: 'PC', lang: 'ZH_CN', tenantCode: 'ANF',
      keyWordWhiteList: ['title', 'subTitle'], phraseQuery: true, storeCode: [shop],
      salesOrgCode: [], conditionRoot: JSON.parse(scope), returnFields: ['spuCode']
    }, signal);
    if (result?.success !== true) throw Error('商品查询失败，请核对 Pioneer 登录和店铺权限。');
    return result.data;
  }, signal, onProgress);
}

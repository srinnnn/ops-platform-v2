export const COLUMBIA_BRAND_ID = '44fb5b8cf9f4700a8ca57bd06605377e';
export const COLUMBIA_APPLICATION_ID = 'p4-columbia-review';
export const COLUMBIA_EXTENSION_NAMESPACE = 'columbia-review';

export const roleNames = {brand: '品牌原表', second: '品牌次表', platform: '平台导出表', master: '商品主数据'};
export const operations = {
  legacy: '常规核价', direct: '直降', membership: '会员', 'fixed-price': '一口价', coupon: '优惠券', web: '网页排期',
};
export const roles = {
  legacy: ['brand', 'platform'],
  direct: ['brand', 'second', 'platform', 'master'],
  membership: ['brand', 'platform', 'master'],
  'fixed-price': ['brand', 'platform'],
  coupon: ['brand'],
  web: ['brand'],
} as const;

export function isColumbia(brand: string, application: string) {
  return brand === COLUMBIA_BRAND_ID && application === COLUMBIA_APPLICATION_ID;
}

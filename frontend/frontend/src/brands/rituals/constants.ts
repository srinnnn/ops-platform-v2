export const RITUALS_BRAND_ID = '6fda585d42e1e842fcdc26a34888c3be';
export const RITUALS_APPLICATION_ID = 'rituals-price-audit';
export const RITUALS_SHOP_ID = 'sit-rituals-review';
export const RITUALS_EXECUTION_CONTRACT = 'rituals-price-audit-v2';
export const RITUALS_EXTENSION_NAMESPACE = 'rituals-price-audit';

export function isRitualsScope(brandId: string, applicationId: string) {
  return brandId === RITUALS_BRAND_ID && applicationId === RITUALS_APPLICATION_ID;
}

export const channels = ['mini_program', 'wechat_shop'] as const;
export const channelNames = {mini_program: '小程序', wechat_shop: '微信小店'};

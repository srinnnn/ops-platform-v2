export const RAPIDO_BRAND_ID = '842552234f8c9496f6c55ba2359ae221';
export const RAPIDO_APPLICATION_ID = 'p4-rapido-review';
export const RAPIDO_P3_APPLICATION_ID = 'p3-rapido-promotion';
export const RAPIDO_SHOP_ID = 'sit-rapido-review';
export const RAPIDO_EXECUTION_CONTRACT = 'rapido-review-v2';
export const RAPIDO_EXTENSION_NAMESPACE = 'rapido-review';
export const retentionMessage = '已超过 180 天保留期，完整明细与原表已按策略归档清理，下方保留永久核心结论摘要。';

export function isRapidoScope(brandId: string, applicationId: string) {
  return brandId === RAPIDO_BRAND_ID && applicationId === RAPIDO_APPLICATION_ID;
}

export const operationNames = {
  listing_before: '上架前复核', listing_after: '上架后复核', price: '调价与促销时段复核',
  coupon: '优惠券复查', promotion_standard: '常规促销标准', promotion_review: '常规促销',
} as const;

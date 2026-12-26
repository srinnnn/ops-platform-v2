export const AF_BRAND_ID = 'e4df136a99874a164cf5910e8f8921c9';
export const HCO_BRAND_ID = 'ac21743329a6a4f80f7be4438c19c5ef';
export const AF_HCO_APPLICATION_ID = 'p4-anf-hco-review';
export const AF_HCO_BRAND_CODE_BY_ID = Object.freeze({[AF_BRAND_ID]: 'ANF', [HCO_BRAND_ID]: 'HCO'} as const);
export const AF_HCO_SHOP_BY_BRAND = Object.freeze({ANF: 'ANF0S01', HCO: 'HCO0S01'} as const);
export type BrandId = keyof typeof AF_HCO_BRAND_CODE_BY_ID;

export function isAfHcoBrandId(brandId: string): brandId is BrandId {
  return Object.hasOwn(AF_HCO_BRAND_CODE_BY_ID, brandId);
}

export function scopeFor(brand_id: string) {
  if (!isAfHcoBrandId(brand_id)) throw Error('请核对所选品牌。');
  const brand = AF_HCO_BRAND_CODE_BY_ID[brand_id];
  return {brand_id, brand, shop_id: AF_HCO_SHOP_BY_BRAND[brand], application_id: AF_HCO_APPLICATION_ID};
}
export type Scope = ReturnType<typeof scopeFor>;
export const retentionNotice = '原表与完整明细已超过 180 天保存期清理，核心结论摘要已永久保留';

export const BAPE_BRAND_ID = 'b3fcfcc319ba669fae2a92780cc62601';
export const BAPE_APPLICATION_ID = 'p4-bape-price-verification';
export const BAPE_SHOP_ID = '22';
export const BAPE_STORE_NAME = 'Bape商城';
export const BAPE_EXECUTION_CONTRACT = 'bape-price-review-v2';
export const BAPE_EXTENSION_NAMESPACE = 'bape-price-review';

export const bapeScope = Object.freeze({
  brand_id: BAPE_BRAND_ID, application_id: BAPE_APPLICATION_ID, shop_id: BAPE_SHOP_ID,
});

export function isBapeScope(brandId: string, applicationId: string) {
  return brandId === BAPE_BRAND_ID && applicationId === BAPE_APPLICATION_ID;
}

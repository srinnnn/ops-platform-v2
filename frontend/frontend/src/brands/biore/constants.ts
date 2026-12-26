export const BIORE_BRAND_ID = 'f394db42f21dc0b14546113c6bad3224';
export const BIORE_REVIEW_APPLICATION_ID = 'p4-biore-review';
export const BIORE_EXTENSION_NAMESPACE = 'biore-review';
export const BIORE_EXECUTION_CONTRACT = 'biore-review-v2';

export function isBioreScope(brandId: string, applicationId: string) {
  return brandId === BIORE_BRAND_ID && applicationId === BIORE_REVIEW_APPLICATION_ID;
}

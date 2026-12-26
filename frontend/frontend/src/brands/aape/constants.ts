export const AAPE_APPLICATION_ID = 'p4-aape-price-verification';
export const AAPE_EXECUTION_CONTRACT = 'aape-price-review-v2';
export const AAPE_EXTENSION_NAMESPACE = 'aape-price-review';

export function isAapeScope(applicationId: string) {
  return applicationId === AAPE_APPLICATION_ID;
}

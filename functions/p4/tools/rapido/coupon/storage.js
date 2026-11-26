// Coupon data stays separate from the Excel review modules in this extension.
export const COUPON_STORAGE_PREFIX='coupon:';
export const couponStorage={
  async get(keys){
    const names=typeof keys==='string'?[keys]:keys;
    const stored=await chrome.storage.local.get(names.map(key=>COUPON_STORAGE_PREFIX+key));
    return Object.fromEntries(names.filter(key=>Object.hasOwn(stored,COUPON_STORAGE_PREFIX+key)).map(key=>[key,stored[COUPON_STORAGE_PREFIX+key]]));
  },
  async set(values){return chrome.storage.local.set(Object.fromEntries(Object.entries(values).map(([key,value])=>[COUPON_STORAGE_PREFIX+key,value])));},
};

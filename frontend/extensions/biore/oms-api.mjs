export const OMS_ORIGIN = 'https://oms4.baozun.com';
export const OMS_EXPECTED_SHOP = '碧柔天猫官方旗舰店（新）';
export const OMS_SHOP_CODE = 'BIORE0S04';
export const OMS_ALLOWED_PATHS = Object.freeze(['searchSpInfoList', 'searchSingleSpInfo']);

export function verifyOmsShop(name, code = OMS_SHOP_CODE, origin = OMS_ORIGIN) {
  if (origin !== OMS_ORIGIN || name !== OMS_EXPECTED_SHOP || code !== OMS_SHOP_CODE)
    throw Object.assign(Error('请切换到碧柔天猫官方旗舰店（新）。'), {code: 'WRONG_SHOP'});
  return true;
}

export function omsQuery(action, {page = 0, id, spDocNo, shopCode}) {
  if (action === 'oms.searchSpInfoList' && Number.isSafeInteger(page) && page >= 0 && page < 100)
    return {action, page};
  if (action === 'oms.searchSingleSpInfo' && typeof id === 'string' && /^[a-f0-9]{24}$/.test(id)
      && typeof spDocNo === 'string' && /^PM\d{8,30}$/.test(spDocNo)) {
    verifyOmsShop(OMS_EXPECTED_SHOP, shopCode ?? null);
    return {action, id, spDocNo, shopCode};
  }
  throw Object.assign(Error('请核对 OMS 查询、页码或活动编号。'), {code: 'INVALID_QUERY'});
}

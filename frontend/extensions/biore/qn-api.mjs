export const QN_ORIGIN = 'https://qn.taobao.com';
export const QN_EXPECTED_SHOP = '碧柔官方旗舰店';

export function verifyQnShop(name, origin = QN_ORIGIN) {
  if (origin !== QN_ORIGIN || name !== QN_EXPECTED_SHOP)
    throw Object.assign(Error('请切换到碧柔官方旗舰店。'), {code: 'WRONG_SHOP'});
  return true;
}

export function qnQuery(action, {itemId, page = 1}) {
  if (action !== 'qn.gifts' && (typeof itemId !== 'string' || !/^\d{5,30}$/.test(itemId)))
    throw Object.assign(Error('请核对商品 ID。'), {code: 'INVALID_QUERY'});
  if (action === 'qn.price') return {action, itemId};
  if (!Number.isSafeInteger(page) || page < 1 || page > 100)
    throw Object.assign(Error('请核对千牛页码。'), {code: 'INVALID_QUERY'});
  if (action === 'qn.coupons') return {action, itemId, page};
  if (action === 'qn.gifts') return {action, page};
  throw Object.assign(Error('不支持此查询。'), {code: 'INVALID_QUERY'});
}

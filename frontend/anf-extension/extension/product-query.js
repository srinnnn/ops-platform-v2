'use strict';

globalThis.collectProducts = async ({shop, conditionRoot, request, onPage, signal}) => {
  const endpoint = 'https://unexapi.baozun.com/pd-searcher/products/search-list';
  const size = 100;
  signal?.throwIfAborted();
  if (!['ANF0S01', 'HCO0S01'].includes(shop) || !conditionRoot || typeof conditionRoot !== 'object' ||
      Array.isArray(conditionRoot) || !Object.keys(conditionRoot).length) {
    throw new Error('无法确认活动店铺和商品范围，请核对活动编号。');
  }
  const scope = JSON.stringify(conditionRoot);
  const seen = new Set();
  let total, first_codes, last_codes;

  async function read(offset) {
    signal?.throwIfAborted();
    const result = await request(endpoint, {
      needTotalElements: true, offset, size, businessCode: 'PC', lang: 'ZH_CN', tenantCode: 'ANF',
      keyWordWhiteList: ['title', 'subTitle'], phraseQuery: true, storeCode: [shop],
      salesOrgCode: [], conditionRoot: JSON.parse(scope), returnFields: ['spuCode']
    }, signal);
    signal?.throwIfAborted();
    const data = result?.data;
    if (result?.success !== true || !Number.isSafeInteger(data?.count) || data.count < 1 ||
        data.count > 100000 || !Array.isArray(data.results)) {
      throw new Error('Pioneer 未返回可核对的商品清单，请确认活动商品范围后重试。');
    }
    total ??= data.count;
    if (total !== data.count || data.results.length !== Math.min(size, total - offset)) {
      throw new Error('商品数量发生变化或本批商品不完整，请重新核对。');
    }
    return data.results.map(item => {
      const code = item?.spuCode;
      if (typeof code !== 'string' || !code || code.trim() !== code || code.length > 128 ||
          /[\u0000-\u001f\u007f-\u009f]/.test(code)) {
        throw new Error('Pioneer 返回的商品编码不完整，请核实活动商品。');
      }
      return code;
    });
  }

  for (let offset = 0; total === undefined || offset < total; offset += size) {
    const codes = await read(offset);
    for (const code of codes) {
      if (seen.has(code)) throw new Error('商品编码重复，无法确认是否漏读，请重新核对。');
      seen.add(code);
    }
    first_codes ??= codes.slice();
    last_codes = codes.slice();
    onPage({number: offset / size + 1, codes, total});
  }
  const lastOffset = Math.floor((total - 1) / size) * size;
  for (const offset of new Set([0, lastOffset])) {
    const original = offset === 0 ? first_codes : last_codes;
    const current = await read(offset);
    if (current.some((code, index) => code !== original[index])) {
      throw new Error('复核时发现活动商品已变化，请按最新范围重新核对。');
    }
  }
  return {total, first_codes, last_codes};
};

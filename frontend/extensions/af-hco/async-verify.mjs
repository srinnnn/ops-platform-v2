export const pageSize = 100;

export async function verifyProducts(read, signal, onProgress) {
  const pages = [];
  const seen = new Set();
  let total;
  async function page(offset) {
    signal?.throwIfAborted();
    const data = await read(offset);
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(data?.count) || data.count < 1 || data.count > 100000 ||
        !Array.isArray(data.results)) throw Error('商品总数异常，请核对活动商品范围。');
    total ??= data.count;
    if (data.count !== total || data.results.length !== Math.min(pageSize, total - offset)) {
      throw Error('商品总数变化或分页不完整，请核对商品清单。');
    }
    return data.results.map(item => {
      const code = item?.spuCode;
      if (typeof code !== 'string' || !/^[^#\s\p{Cc}][^\s\p{Cc}]{0,127}$/u.test(code)) {
        throw Error('商品编码不完整，请核对 Pioneer 中的 SPU 编码。');
      }
      return code;
    });
  }

  for (let offset = 0; total === undefined || offset < total; offset += pageSize) {
    const codes = await page(offset);
    for (const code of codes) {
      if (seen.has(code)) throw Error('商品编码重复，无法确认商品清单完整。');
      seen.add(code);
    }
    pages.push({number: pages.length + 1, codes});
    onProgress?.({read: seen.size, total});
  }

  async function recheck(index) {
    const current = await page(index * pageSize);
    if (current.some((code, i) => pages[index].codes[i] !== code)) {
      throw Error('复核时发现商品首尾页已变化，请核对商品清单。');
    }
    return current;
  }
  const first_codes = await recheck(0);
  const last_codes = pages.length === 1 ? first_codes : await recheck(pages.length - 1);
  return {total, pages, first_codes, last_codes};
}

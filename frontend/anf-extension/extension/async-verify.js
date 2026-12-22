'use strict';

globalThis.createVerifier = function createVerifier({brand, activityId, shop, signal, onProgress}) {
  if (!['ANF', 'HCO'].includes(brand) || shop !== brand + '0S01' ||
      typeof activityId !== 'string' || !/^P[0-9]{1,79}$/.test(activityId)) {
    throw new Error('品牌、店铺或活动编号不匹配，请重新核对。');
  }

  const pages = [];
  const seen = new Set();
  let total, failure, closed = false;

  function abort() {
    failure ??= new DOMException('商品核验已取消。', 'AbortError');
  }

  function check() {
    if (signal?.aborted) abort();
    if (failure) throw failure;
    if (closed) throw new Error('商品核验已结束。');
  }

  function copy(codes) {
    return Array.isArray(codes) && codes.length <= 100 ? [...codes] : [];
  }

  function verify(number, codes, count) {
    if (!Number.isInteger(count) || count < 1 || count > 100000 || (total !== undefined && count !== total)) {
      throw new Error('商品总数异常或发生变化，请重新读取活动。');
    }
    if (number !== pages.length + 1 || seen.size >= count ||
        codes.length !== Math.min(100, count - seen.size)) {
      throw new Error('商品分页不连续或条数不符，无法确认完整性。');
    }
    for (const code of codes) {
      if (typeof code !== 'string' || !/^[^#\s\p{Cc}][^\s\p{Cc}]{0,127}$/u.test(code)) {
        throw new Error('商品编号缺失或格式异常，请核对 Pioneer 商品。');
      }
      if (seen.has(code)) throw new Error('商品编号重复，无法排除漏读，请重新读取活动。');
      seen.add(code);
    }
    total = count;
    pages.push({number, codes});
    onProgress?.({read: seen.size, total});
  }

  function push(page) {
    check();
    const {number, total: count} = page ?? {};
    const codes = copy(page?.codes);
    queueMicrotask(() => {
      if (failure || signal?.aborted) return;
      try {
        verify(number, codes, count);
      } catch (error) {
        failure = error instanceof Error ? error : new Error('商品核验已中断。');
      }
    });
  }

  async function finish(boundary) {
    check();
    closed = true;
    const count = boundary?.total;
    const first_codes = copy(boundary?.first_codes);
    const last_codes = copy(boundary?.last_codes);
    // All previously queued page checks run before this continuation.
    await Promise.resolve();
    if (signal?.aborted) abort();
    if (failure) throw failure;
    if (!pages.length || total !== count || seen.size !== total) {
      throw new Error('商品尚未读完或总数已变化，无法生成完整结果。');
    }
    const same = (a, b) => a.length === b.length && a.every((code, i) => code === b[i]);
    if (!same(first_codes, pages[0].codes) || !same(last_codes, pages[pages.length - 1].codes)) {
      throw new Error('商品首尾页已变化，请重新读取活动。');
    }
    return {brand, activity_id: activityId, shop_id: shop, total, pages, first_codes, last_codes};
  }

  return {push, finish, abort};
};

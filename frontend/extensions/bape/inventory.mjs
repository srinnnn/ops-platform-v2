import {fail, positiveId, verifyBapeIdentity} from './weisas-api.mjs';
import {createdMs, sha256} from './export-flow.mjs';

export function parseSalePriceCents(raw) {
  const text = String(raw);
  if (!['number', 'string'].includes(typeof raw) || !/^\d+(\.\d{1,2})?$/.test(text))
    fail('INVALID_PRICE', '销售价格式异常，请核对智慧商城中的价格。');
  const [whole, fraction = ''] = text.split('.');
  const cents = Number(whole + fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) fail('INVALID_PRICE', '销售价超出范围，请核对商品。');
  return cents;
}

function changed() {
  fail('INVENTORY_CHANGED', '盘点数据有变化或不完整，请核对原任务。');
}

function checkRows(rows) {
  const ids = new Set(), codes = new Set();
  for (const [id, code] of rows) {
    if (typeof id !== 'string' || !id || typeof code !== 'string' || !code.trim()) changed();
    if (ids.has(id) || codes.has(code))
      fail('INVENTORY_DUPLICATE', '盘点出现重复编号或编码，请核对商品和规格。');
    ids.add(id);
    codes.add(code);
  }
  return codes;
}

function hashJson(value) {
  return sha256(new TextEncoder().encode(JSON.stringify(value)));
}

export async function computeInventorySha256(products, skus) {
  const codes = checkRows(products);
  checkRows(skus);
  for (const [, , itemCode, cents, enabled] of skus) {
    if (!codes.has(itemCode) || !Number.isSafeInteger(cents) || cents < 0 || typeof enabled !== 'boolean')
      changed();
  }
  const byId = (a, b) => a[0] < b[0] ? -1 : a[0] === b[0] ? 0 : 1;
  return hashJson([[...products].sort(byId), [...skus].sort(byId)]);
}

export function expectedExportParts(totalProducts) {
  return Math.max(1, Math.ceil(totalProducts / 10000));
}

async function* pages(load, pageSize, signal) {
  let count, pageCount;
  for (let page = 1; ; page++) {
    signal?.throwIfAborted();
    const {list, paginator: p} = await load(page) ?? {};
    signal?.throwIfAborted();
    if (!Array.isArray(list) || p?.page !== page || (p.pageSize !== undefined && p.pageSize !== pageSize)
        || !Number.isSafeInteger(p.totalCount) || p.totalCount < 0
        || (p.totalPages !== Math.ceil(p.totalCount / pageSize) && !(p.totalCount === 0 && p.totalPages === 1))
        || list.length !== Math.min(pageSize, p.totalCount - (page - 1) * pageSize)
        || (p.hasNextPage !== undefined && p.hasNextPage !== (page < p.totalPages))
        || (page > 1 && (count !== p.totalCount || pageCount !== p.totalPages))) changed();
    count = p.totalCount;
    pageCount = p.totalPages;
    yield {list, page, totalPages: pageCount};
    if (page >= pageCount) break;
  }
}

export async function readHistory(client, submittedAfterMs, signal) {
  const records = [], seen = new Set();
  for await (const {list} of pages(page => client.history(page, signal), 10, signal)) {
    for (const rec of list) {
      const id = positiveId(rec.id);
      if (seen.has(id)) changed();
      seen.add(id);
      records.push(rec);
    }
    // 保留跨出时间窗的整页，避免漏掉同一分钟内已有的导出。
    if (list.some(rec => createdMs(rec.createTime) < submittedAfterMs - 60000)) break;
  }
  return records;
}

export async function collectFullInventory(client, {expectedOperatorId, onProgress, signal} = {}) {
  signal?.throwIfAborted();
  const {operatorId} = await verifyBapeIdentity(client, expectedOperatorId, signal);
  const checkIdentity = () => verifyBapeIdentity(client, operatorId, signal);
  const products = [], skus = [], sellingIds = [];
  for (const listStatus of ['2', '1']) {
    const load = page => client.items(page, listStatus, signal);
    for await (const {list, page, totalPages} of pages(load, 100, signal)) {
      for (const item of list) {
        const id = positiveId(item.id);
        products.push([id, item.code]);
        if (listStatus === '2') sellingIds.push(id);
      }
      onProgress?.({stage: listStatus === '2' ? 'selling' : 'warehouse', page, totalPages});
    }
    await checkIdentity();
  }

  async function loadPrices(page) {
    try { return await client.prices(page, signal); }
    catch (error) {
      if (error.code !== 'GATEWAY_TIMEOUT') throw error;
      await checkIdentity();
      return client.prices(page, signal);
    }
  }
  for await (const {list, page, totalPages} of pages(loadPrices, 500, signal)) {
    for (const sku of list) {
      if (![0, 1].includes(sku.skuStatus)) changed();
      skus.push([positiveId(sku.skuId), sku.skuCode, sku.itemCode,
        parseSalePriceCents(sku.storeSalePrice), sku.skuStatus === 1]);
    }
    onProgress?.({stage: 'prices', page, totalPages});
  }
  const inventorySha256 = await computeInventorySha256(products, skus);
  const sellingIdsSha256 = await hashJson(sellingIds.sort());
  await checkIdentity();
  const now = Date.now();
  const history = await readHistory(client, now, signal);
  await checkIdentity();
  signal?.throwIfAborted();
  return {
    operatorId, submittedAfter: new Date(now).toISOString(), expectedProducts: products.length,
    expectedSkus: skus.length, expectedParts: expectedExportParts(products.length),
    sellingCount: sellingIds.length, warehouseCount: products.length - sellingIds.length,
    sellingIdsSha256, baselineIds: history.map(rec => String(rec.id)), inventorySha256,
  };
}

import {fail, positiveId, verifyAapeIdentity} from './weisas-api.mjs';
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

// 盘点接口同步返回摘要。按 SHA-256 的大端字序处理 UTF-8，ZIP 摘要另用 Web Crypto。
const roundConstants = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotate(x, n) {
  return (x >>> n) | (x << (32 - n));
}

function digestHex(bytes) {
  const state = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setBigUint64(padded.length - 8, BigInt(bytes.length) * 8n);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + 4 * i);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15], y = w[i - 2];
      const s0 = rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3);
      const s1 = rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i++) {
      const sum1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
      const sum0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
      const t1 = h + sum1 + ((e & f) ^ (~e & g)) + roundConstants[i] + w[i];
      const t2 = sum0 + ((a & b) ^ (a & c) ^ (b & c));
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    state[0] += a; state[1] += b; state[2] += c; state[3] += d;
    state[4] += e; state[5] += f; state[6] += g; state[7] += h;
  }
  return Array.from(state, x => x.toString(16).padStart(8, '0')).join('');
}

function unique(set, value) {
  if (typeof value !== 'string' || !value.trim()) changed();
  if (set.has(value)) fail('INVENTORY_DUPLICATE', '盘点出现重复编号或编码，请核对商品和规格。');
  set.add(value);
}

export function computeInventorySha256(rows) {
  const codes = new Set();
  const tuples = rows.map(({product_code, sku_code, sale_price_cents, sku_status}) => {
    unique(codes, sku_code);
    if (typeof product_code !== 'string' || !product_code.trim()
        || !Number.isSafeInteger(sale_price_cents) || sale_price_cents < 0
        || (sku_status !== undefined && ![0, 1].includes(sku_status))) changed();
    return [product_code, sku_code, sale_price_cents, sku_status];
  });
  tuples.sort((a, b) => a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
  return digestHex(new TextEncoder().encode(JSON.stringify(tuples)));
}

export function expectedExportParts(totalSkus) {
  if (!Number.isSafeInteger(totalSkus) || totalSkus < 0) changed();
  return Math.max(1, Math.ceil(totalSkus / 10000));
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

export async function collectFullInventory(client, options = client) {
  const {expectedShopId, expectedStoreName, expectedOperatorId, signal} = options;
  signal?.throwIfAborted();
  const identity = {expectedShopId, expectedStoreName, expectedOperatorId, signal};
  const {operatorId, shopName} = await verifyAapeIdentity(client, identity);
  const checkIdentity = () => verifyAapeIdentity(client, {...identity, expectedStoreName: shopName, expectedOperatorId: operatorId});
  const productIds = new Set(), products = new Set(), skuIds = new Set(), skus = [], sellingIds = [];
  for (const listStatus of ['2', '1']) {
    const load = page => client.items(page, listStatus, signal);
    for await (const {list} of pages(load, 100, signal)) {
      for (const item of list) {
        const id = positiveId(item.id);
        unique(productIds, id);
        unique(products, item.code);
        if (listStatus === '2') sellingIds.push(id);
      }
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
  for await (const {list} of pages(loadPrices, 500, signal)) {
    for (const sku of list) {
      if (!products.has(sku.itemCode) || ![0, 1].includes(sku.skuStatus)) changed();
      unique(skuIds, positiveId(sku.skuId));
      skus.push({product_code: sku.itemCode, sku_code: sku.skuCode,
        sale_price_cents: parseSalePriceCents(sku.storeSalePrice), sku_status: sku.skuStatus});
    }
  }
  const inventorySha256 = computeInventorySha256(skus);
  const sellingIdsSha256 = await sha256(new TextEncoder().encode(JSON.stringify(sellingIds.sort())));
  await checkIdentity();
  const now = Date.now();
  const history = await readHistory(client, now, signal);
  await checkIdentity();
  signal?.throwIfAborted();
  return {
    shopId: expectedShopId, operatorId, submittedAfter: new Date(now).toISOString(), expectedProducts: products.size,
    expectedSkus: skus.length, expectedParts: expectedExportParts(skus.length),
    sellingCount: sellingIds.length, warehouseCount: products.size - sellingIds.length,
    sellingIdsSha256, baselineIds: history.map(rec => String(rec.id)), inventorySha256,
  };
}

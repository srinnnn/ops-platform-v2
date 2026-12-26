import './weisas-content.js';

export const {
  WEISAS_ORIGIN, LOGIN_EXPIRED_CODES, readWeisasAuthorization, parseWeisasResponse, createMiniWeisasClient
} = globalThis[Symbol.for('rituals.weisas')];

function fail(code) {
  throw Object.assign(Error(code), {code});
}

export async function verifyMiniIdentity(client, expectedShopId, expectedOperatorId, signal) {
  signal?.throwIfAborted();
  const shop = await client.read('store', {}, signal);
  if (shop.id !== expectedShopId || !shop.name?.trim()) fail('SHOP');
  signal?.throwIfAborted();
  const operatorId = await client.read('user', {}, signal);
  if (expectedOperatorId !== undefined && operatorId !== expectedOperatorId) fail('OPERATOR_CHANGED');
  return {shopId: shop.id, operatorId, shop};
}

async function readPages(client, signal, previous, query) {
  const result = [];
  const seen = new Set();
  const action = query ? 'prices' : 'products';
  for (let page = 1; ; page++) {
    signal?.throwIfAborted();
    const entry = await client.read(action, {page, code: query?.code}, signal);
    const {total, pages, rows} = entry;
    if (entry.page !== page || (page > 1 && total !== result[0].total) ||
        (pages !== Math.ceil(total / 100) && !(total === 0 && pages === 1)) ||
        rows.length !== Math.min(100, total - (page - 1) * 100)) fail('FORMAT');
    for (const row of rows) {
      const key = query ? [row.item_id, row.sku_id].join('/') : String(row.id);
      if (seen.has(key)) fail('FORMAT');
      seen.add(key);
      // Fuzzy results can overlap across different codes in the same pass.
      if (query && row.sku_code === query.code) {
        if (query.exactMatches.has(key)) fail('FORMAT');
        query.exactMatches.add(key);
      }
      const product = query?.products.get(String(row.item_id));
      if (product && (product.code !== row.item_code ||
          !product.sku_ids.some(id => String(id) === String(row.sku_id)))) fail('FORMAT');
    }
    if (previous && JSON.stringify(previous[page - 1]) !== JSON.stringify(entry)) fail('DRIFT');
    result.push(entry);
    if (page >= pages) return result;
  }
}

async function readPrices(client, codes, catalogue, signal, previous) {
  const queries = [], exactMatches = new Set();
  const products = new Map(catalogue.flatMap(page => page.rows.map(item => [String(item.id), item])));
  for (const [i, code] of codes.entries()) {
    const pages = await readPages(client, signal, previous?.[i].pages, {code, products, exactMatches});
    queries.push({code, pages});
  }
  return queries;
}

export async function collectMiniChannel({client, expectedShopId, codes, signal}) {
  if (!Array.isArray(codes) || !codes.length || new Set(codes).size !== codes.length ||
      !codes.every(code => typeof code === 'string' && /^\d{6,12}$/.test(code))) fail('FORMAT');
  const requested_codes = [...codes];
  const first = await verifyMiniIdentity(client, expectedShopId, undefined, signal);
  const before = await readPages(client, signal);
  const queries = await readPrices(client, requested_codes, before, signal);
  const second = await verifyMiniIdentity(client, expectedShopId, first.operatorId, signal);
  if (JSON.stringify(first.shop) !== JSON.stringify(second.shop)) fail('SHOP');
  const after = await readPages(client, signal, before);
  const queries_after = await readPrices(client, requested_codes, after, signal, queries);
  signal?.throwIfAborted();
  return {channel: 'mini_program', captured_at: Date.now() / 1000, requested_codes,
    shop_before: first.shop, shop_after: second.shop, before, after, queries, queries_after};
}

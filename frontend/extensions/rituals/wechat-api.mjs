import './wechat-content.js';

export const {
  WECHAT_ORIGIN, WECHAT_GOODS_PATH, WECHAT_ACCOUNT_PATH,
  readBizMagicFromCookie, parseRetryAfter, classifyWechatFailure, createWechatClient
} = globalThis[Symbol.for('rituals.wechat')];
export const MIN_GAP_MS = 1000;
export const MAX_GAP_MS = 3000;

function stop(stage, issue = 'FORMAT', code = 'ACCESS') {
  throw Object.assign(Error(code), {code, stage, issue, retryAt: null});
}

export function groupCodesIntoBatches(codes) {
  if (!Array.isArray(codes) || new Set(codes).size !== codes.length ||
      !codes.every(code => typeof code === 'string' && /^\d{6,12}$/.test(code))) stop('products');
  const groups = [];
  for (let i = 0; i < codes.length; i += 2) groups.push(codes.slice(i, i + 2));
  return groups;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Save the actual page boundaries per search as well as the unique, first-seen catalogue.
async function search(read, groups, first) {
  const batches = [], items = new Map();
  for (const [index, codes] of groups.entries()) {
    const pages = [], ids = new Set();
    for (let page = 1; ; page++) {
      const {total, rows} = await read('products', {codes, page});
      if ((page > 1 && total !== pages[0].total) || rows.length !== Math.min(20, total - ids.size))
        stop('products');
      const entry = {page, total, ids: rows.map(row => row.id)};
      if (first && !same(first.batches[index][page - 1], entry)) stop('products', 'DRIFT');
      pages.push(entry);
      for (const row of rows) {
        if (ids.has(row.id)) stop('products');
        ids.add(row.id);
        if ((items.has(row.id) && !same(items.get(row.id), row)) ||
            (first && !same(first.items.get(row.id), row))) stop('products', 'DRIFT');
        items.set(row.id, row);
      }
      if (ids.size === total) break;
    }
    batches.push(pages);
  }
  const catalogue = [], rows = Array.from(items.values());
  for (let i = 0; i < rows.length || i === 0; i += 20) {
    catalogue.push({page: 1 + i / 20, total: rows.length, rows: rows.slice(i, i + 20)});
  }
  return {batches, items, catalogue};
}

async function readDetails(read, items) {
  const details = [];
  for (const {id, quotes} of items.values()) {
    const rows = await read('details', {id, quotes});
    const remaining = new Map(quotes.map(quote => [quote.sku_id, quote]));
    for (const row of rows) {
      const quote = remaining.get(row.sku_id);
      if (row.product_id !== id || !quote) stop('details');
      if (row.snapshot !== quote.snapshot || row.detail_price !== quote.list_price) stop('details', 'DRIFT');
      remaining.delete(row.sku_id);
    }
    if (remaining.size) stop('details');
    details.push({requested_id: id, rows});
  }
  return details;
}

export async function collectWechatChannel({
  client, verifyAccount, expectedShopId, codes, signal,
  sleepFn = ms => new Promise(resolve => setTimeout(resolve, ms)), nowFn = () => performance.now()
}) {
  const groups = groupCodesIntoBatches(codes);
  if (!groups.length) stop('products');
  const requested_codes = [...codes];
  let gap = 0;
  async function read(stage, args) {
    signal?.throwIfAborted();
    if (gap) await sleepFn(gap);
    signal?.throwIfAborted();
    const start = nowFn();
    const data = await client.read(stage, args, signal);
    gap = Math.min(MAX_GAP_MS, MIN_GAP_MS + Math.ceil(Math.max(0, nowFn() - start)));
    signal?.throwIfAborted();
    return data;
  }
  async function identity(previous) {
    signal?.throwIfAborted();
    const shop = await verifyAccount();
    signal?.throwIfAborted();
    if (!/^wx[a-f0-9]{16}$/.test(shop?.id) || shop.id !== expectedShopId ||
        typeof shop.name !== 'string' || !shop.name.trim() || shop.name.length > 1000 ||
        (previous && previous.name !== shop.name)) stop('account', 'SHOP', 'SHOP');
    return {id: shop.id, name: shop.name};
  }

  const initial = await identity();
  const first = await search(read, groups);
  const details = await readDetails(read, first.items);
  await identity(initial);
  const last = await search(read, groups, first);
  const final = await identity(initial);
  const search_batches = groups.map((codes, i) => ({codes, before: first.batches[i], after: last.batches[i]}));
  return {channel: 'wechat_shop', identity_source: 'account-shop-id-v1', captured_at: Date.now() / 1000,
    shop_before: [initial], shop_after: [final], requested_codes, search_batches,
    before: first.catalogue, after: last.catalogue, details};
}

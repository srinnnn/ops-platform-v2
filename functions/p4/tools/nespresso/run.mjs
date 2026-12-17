import {readFileSync} from 'node:fs';
import {review, statuses, toCsv} from './review.mjs';

const {source, records, overrides} = JSON.parse(readFileSync(0, 'utf8'));
const text = value => typeof value === 'string' && value.trim() !== '';
if (!Array.isArray(records) || !records.length) throw Error('缺少已采集的报名明细。');
if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
  throw Error('人工匹配记录格式错误。');
}

const seen = new Set();
const products = new Map();
const details = records.map(row => {
  const {marketingId, productId, activity, status, spec, skuId = '', singleSku = false, price} = row ?? {};
  if (![marketingId, productId, activity, spec].every(text) || !statuses.includes(status)
      || typeof skuId !== 'string' || typeof singleSku !== 'boolean'
      || (price != null && !['string', 'number'].includes(typeof price))) {
    throw Error('请检查报名状态、活动、营销 ID、商品 ID 和规格信息。');
  }
  const key = JSON.stringify([marketingId, productId, skuId || spec]);
  if (seen.has(key)) throw Error('同一报名规格出现多条记录，请核对采集范围。');
  seen.add(key);
  const product = JSON.stringify([marketingId, productId]);
  if (products.has(product) && (singleSku || products.get(product))) {
    throw Error('同一报名商品有多个规格，无法按单规格核价。');
  }
  products.set(product, singleSku);
  // Rebuild the row from source facts. Never carry over a client result or reference.
  return {key, marketingId, productId, activity, status, spec, skuId, singleSku, price,
    source: '淘宝直播 · 闪降活动价', time: text(row.time) ? row.time : ''};
});
const references = new Set(source.map(row => row.key));
for (const [key, reference] of Object.entries(overrides)) {
  if (!seen.has(key) || !references.has(reference)) throw Error('人工匹配的商品或原表行已变化，请重新选择。');
}
const rows = details.map(row => review(row, source, overrides));
// A price row is not a shared price policy for multiple SKUs. Resolve all
// collisions before computing counts or exporting any line as a confirmed match.
const matches = new Map();
for (const row of rows) {
  if (!row.reference || String(row.reference.productId ?? '').trim() !== row.productId.trim()) continue;
  const key = JSON.stringify([row.marketingId.trim(), row.productId.trim(), row.reference.key]);
  if (!matches.has(key)) matches.set(key, []);
  matches.get(key).push(row);
}
for (const group of matches.values()) {
  if (group.length < 2) continue;
  for (const row of group) {
    Object.assign(row, {result: '匹配待确认', matchMethod: '多个规格对应同一行报名价，请核对原表',
      reference: null, expected: null, difference: null});
  }
}
const counts = {};
for (const row of rows) counts[row.result] = (counts[row.result] ?? 0) + 1;
process.stdout.write(JSON.stringify({rows, counts, csv: toCsv(rows)}));

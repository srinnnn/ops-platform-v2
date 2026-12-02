import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { handleConfigPreview } from './workstation-preview/config-preview.mjs';

const brand = 'b3fcfcc319ba669fae2a92780cc62601';
const path = '/api/p3/v1/brands/' + brand + '/bape-price-previews';
const body = {
  mode: 'DIRECT', grain: 'PLU', targets: [{ source_row: 2, code: 'EXAMPLECODE01', target_price: '10.00' }],
  snapshot: { brand_id: brand, observed_at: '2026-11-24T12:00:00+08:00', prices: [{
    product_code: 'EXAMPLECODE01', sku_code: 'EXAMPLECODE01RED', product_id: 'sample', sku_id: 'red',
    sale_price: '10.01', tag_price: '20.00', sku_status: '启用中', price_type: '标准价格',
  }] },
};

async function preview(input, route = path, role = {}) {
  const bytes = Buffer.from(JSON.stringify(input));
  const req = Readable.from([bytes]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json', 'content-length': String(bytes.length) };
  return handleConfigPreview(req, null, new URL(route, 'http://localhost'),
    (body, status) => ({ body, status }), role);
}

test('returns a real P3 difference, no writes and stable digest', async () => {
  const first = await preview(body);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.writes_performed, 0);
  assert.equal(first.body.rows[0].difference, '-0.01');
  assert.equal(first.body.preview_sha256, (await preview(body)).body.preview_sha256);
});

test('rejects invalid pricing, mismatched brand, revoked grants and absent login', async () => {
  assert.equal((await preview({})).status, 422);
  assert.equal((await preview(body, path.replace(brand, 'other'))).status, 404);
  assert.equal((await preview(body, path, { denied: true })).status, 403);
  assert.equal((await preview(body, path, { signedOut: true })).status, 401);
});

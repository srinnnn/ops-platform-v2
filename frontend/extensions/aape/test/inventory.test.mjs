import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createWeisasClient, verifyAapeIdentity, WEISAS_ORIGIN} from '../weisas-api.mjs';
import {collectFullInventory, computeInventorySha256, expectedExportParts, parseSalePriceCents} from '../inventory.mjs';
import {matchExportHistory, createTransferStore, base64ToBytes} from '../export-flow.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const clientWith = fetchImpl => createWeisasClient({origin: WEISAS_ORIGIN, fetchImpl});

test('shop configuration is mandatory and store names are exact when configured', async () => {
  const client = {getStoreDetail: () => ({id: 74, name: '小程序 aApE'}), getUserInfo: () => ({id: 12})};
  for (const expectedShopId of [undefined, null, 74, '', '0', '-1', '074', '74 ', '92'])
    await assert.rejects(verifyAapeIdentity(client, {expectedShopId}), {code: 'WRONG_SHOP'});
  const options = {expectedShopId: '74'};
  assert.equal((await verifyAapeIdentity(client, options)).operatorId, '12');
  await assert.rejects(verifyAapeIdentity(client, {...options, expectedStoreName: '小程序 AAPE'}), {code: 'WRONG_SHOP'});
  await assert.rejects(verifyAapeIdentity(client, {...options, expectedOperatorId: '13'}), {code: 'OPERATOR_CHANGED'});
  client.getStoreDetail = () => ({id: '81', name: '专营商城'});
  await assert.rejects(verifyAapeIdentity(client, {expectedShopId: '81'}), {code: 'WRONG_SHOP'});
  const ok = await verifyAapeIdentity(client, {expectedShopId: '81', expectedStoreName: '专营商城'});
  assert.equal(ok.shopId, '81');
});

test('same-origin requests, expired sessions, unknown exports and invalid downloads', async () => {
  assert.throws(() => createWeisasClient({origin: WEISAS_ORIGIN + '.invalid'}), {code: 'INVALID_ORIGIN'});
  for (const statusCode of [401, '401', '110101', '110302', '110303', '110304', 999998]) {
    const client = clientWith(async (url, init) => {
      assert.equal(new URL(url).origin, WEISAS_ORIGIN);
      assert.equal(init.mode, 'same-origin');
      assert.equal(init.credentials, 'include');
      assert.equal(init.redirect, 'error');
      assert.equal(init.cache, 'no-store');
      return statusCode === 401 ? new Response(null, {status: 401}) : Response.json({statusCode});
    });
    await assert.rejects(client.getStoreDetail(), {code: 'LOGIN_REQUIRED'});
    await assert.rejects(client.download('7'), {code: 'LOGIN_REQUIRED'});
  }
  const client = clientWith(() => Response.json({statusCode: '100010'}));
  await assert.rejects(client.submit(), {code: 'EXPORT_UNKNOWN'});
  assert.throws(() => client.download('../7'), {code: 'INVALID_ID'});
  await assert.rejects(client.download('7'), {code: 'INVALID_ZIP'});
  const truncated = clientWith(() => new Response('PK\x03\x04' + '0'.repeat(50)));
  await assert.rejects(truncated.download('7'), {code: 'INVALID_ZIP'});
});

test('exact cents, SKU part boundaries and stable synchronous SHA-256 over sorted UTF-8 tuples', () => {
  assert.equal(parseSalePriceCents('90071992547409.91'), Number.MAX_SAFE_INTEGER);
  assert.equal(parseSalePriceCents(0.29), 29);
  for (const raw of ['90071992547409.92', '1e2', '-1', '1.000', '1.', '.5', ' 1', [], null])
    assert.throws(() => parseSalePriceCents(raw), {code: 'INVALID_PRICE'});
  assert.deepEqual([1, 10000, 10001, 20001].map(expectedExportParts), [1, 1, 2, 3]);
  const a = {product_code: '零', sku_code: '01', sale_price_cents: 2};
  const b = {sku_code: '02', sale_price_cents: 80, product_code: '一', sku_status: 0};
  for (let n = 1; n < 130; n++) {
    const code = '零'.repeat(n);
    const expected = hash(JSON.stringify([[code, '01', 2, null], ['一', '02', 80, 0]]));
    assert.equal(computeInventorySha256([b, {...a, product_code: code}]), expected);
  }
  assert.equal(computeInventorySha256([a, b]), computeInventorySha256([b, a]));
  assert.notEqual(computeInventorySha256([a, b]), computeInventorySha256([a, {...b, sku_status: 1}]));
  assert.throws(() => computeInventorySha256([a, a]), {code: 'INVENTORY_DUPLICATE'});
});

function page(list, page = 1, totalCount = list.length, totalPages = 1) {
  return {list, paginator: {page, totalCount, totalPages}};
}

test('full pagination without pageSize, strict SKU status, and identity checks between stages', async () => {
  const products = Array.from({length: 101}, (_, i) => ({id: i + 1, code: String(i)}));
  const sku = {skuId: 2, skuCode: 'X', itemCode: '100', storeSalePrice: '1.09', skuStatus: 0};
  const client = {
    expectedShopId: '81', getStoreDetail: () => ({id: 81, name: 'AAPE'}), getUserInfo: () => ({id: 7}),
    items: (n, status) => status === '1' ? page([{id: 102, code: '101'}])
      : page(products.slice((n - 1) * 100, n * 100), n, 101, 2),
    prices: () => page([sku]), history: () => page([]),
  };
  const result = await collectFullInventory(client);
  assert.equal(result.expectedProducts, 102);
  assert.equal(result.warehouseCount, 1);
  assert.equal(result.inventorySha256, hash('[["100","X",109,0]]'));
  for (const skuStatus of [undefined, '1', 2, false]) {
    client.prices = () => page([{...sku, skuStatus}]);
    await assert.rejects(collectFullInventory(client), {code: 'INVENTORY_CHANGED'});
  }
  client.prices = () => page([{...sku, itemCode: 'absent'}]);
  await assert.rejects(collectFullInventory(client), {code: 'INVENTORY_CHANGED'});
  client.items = () => page(products.slice(0, 1), 1, 101, 2);
  await assert.rejects(collectFullInventory(client), {code: 'INVENTORY_CHANGED'});
  client.items = () => {
    client.getUserInfo = () => ({id: 8});
    return page([]);
  };
  await assert.rejects(collectFullInventory(client), {code: 'OPERATOR_CHANGED'});
});

test('history filters store, operator, time, query and baseline before resolving a unique export', () => {
  const record = {id: 8, userId: 3, storeId: 72, eventType: 102, queryContent: '{"storeId":72,"type":2}',
    createTime: '2026-12-26 09:59:00', eventStatus: 3, fileResult: true};
  const match = records => matchExportHistory(records, {expectedShopId: '72', operatorId: '3',
    baselineIds: ['7'], submittedAfterMs: Date.parse('2026-12-26T02:00:00Z')});
  const ignored = [{id: 7}, {userId: 4}, {storeId: 5}, {eventType: 1}, {queryContent: 'bad'},
    {queryContent: '{"storeId":73,"type":2}'}, {createTime: '2026-12-26 09:58:59'}];
  assert.deepEqual(match(ignored.map(change => ({...record, ...change}))), {state: 'PENDING'});
  assert.equal(match([record]).state, 'COMPLETE');
  assert.equal(match([record, {...record, id: 9}]).state, 'AMBIGUOUS');
  assert.equal(match([{...record, fileResult: false}]).state, 'FAILED');
  assert.equal(match([{...record, eventStatus: 2}]).state, 'PENDING');
});

test('out-of-order chunks, isolation, checksums and automatic release on completion', async () => {
  const bytes = new Uint8Array(22);
  bytes.set([80, 75, 5, 6]);
  const store = createTransferStore({chunkSize: 8});
  const handle = await store.put(bytes, '4', '71');
  assert.equal(handle.sha256, hash(bytes));
  bytes.fill(1);
  const read = (index, operator = '4', shop = '71') => store.readChunk(handle.transferId, index, operator, shop);
  await assert.rejects(read(0, '5'), {code: 'OPERATOR_CHANGED'});
  await assert.rejects(read(0, '4', '72'), {code: 'WRONG_SHOP'});
  await assert.rejects(read(3), {code: 'INVALID_CHUNK'});
  const chunks = [];
  for (const index of [2, 0, 0, 1]) {
    const chunk = await read(index);
    chunks[index] = base64ToBytes(chunk.dataBase64);
    assert.equal(hash(chunks[index]), chunk.sha256);
  }
  assert.equal(hash(Buffer.concat(chunks)), handle.sha256);
  await assert.rejects(read(0), {code: 'TRANSFER_EXPIRED'});
});

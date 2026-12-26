import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {WEISAS_ORIGIN, createWeisasClient, verifyBapeIdentity, readWeisasAuthorization} from '../weisas-api.mjs';
import {parseSalePriceCents, computeInventorySha256, collectFullInventory, readHistory} from '../inventory.mjs';
import {matchExportHistory, createTransferStore, base64ToBytes} from '../export-flow.mjs';

const clientWith = fetchImpl => createWeisasClient({origin: WEISAS_ORIGIN, fetchImpl});
const success = data => Response.json({statusCode: '100010', data});

test('origin, optional credentials, login failures and shop name', async () => {
  assert.throws(() => createWeisasClient({origin: WEISAS_ORIGIN + '.invalid'}), {code: 'INVALID_ORIGIN'});
  for (const value of [null, 'bad', btoa('false'), btoa('""')])
    assert.equal(readWeisasAuthorization({getItem: () => value}), '');
  const client = clientWith(async (url, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(init.mode, 'same-origin');
    assert.equal(init.credentials, 'include');
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    assert.equal('Authorization' in init.headers, false);
    return success(url.endsWith('/detail') ? {id: 22, name: 'Bape商城'} : {id: 42});
  });
  assert.equal((await verifyBapeIdentity(client)).operatorId, '42');
  await assert.rejects(verifyBapeIdentity(client, '43'), {code: 'OPERATOR_CHANGED'});
  await assert.rejects(verifyBapeIdentity(clientWith(() => success({id: 22, name: '错误店铺'}))), {code: 'WRONG_SHOP'});
  for (const statusCode of [401, '110101', '110302', '110303', '110304', 999998]) {
    const expired = clientWith(() => statusCode === 401 ? new Response(null, {status: 401}) : Response.json({statusCode}));
    await assert.rejects(expired.store(), {code: 'LOGIN_REQUIRED'});
    await assert.rejects(expired.download('7'), {code: 'LOGIN_REQUIRED'});
  }
});

test('only confirmed exports and bounded ZIP downloads', async () => {
  const client = clientWith(() => success({}));
  await assert.rejects(client.submit(), {code: 'EXPORT_UNKNOWN'});
  assert.throws(() => client.download('../1'), {code: 'INVALID_ID'});
  await assert.rejects(client.download('1'), {code: 'INVALID_ZIP'});
  const large = clientWith(() => new Response('PK', {headers: {'content-length': String(64 * 1024 ** 2 + 1)}}));
  await assert.rejects(large.download(1), {code: 'INVALID_ZIP'});
});

test('exact cents, canonical UTF-8, duplicate codes and orphan rows', async () => {
  assert.equal(parseSalePriceCents('90071992547409.91'), Number.MAX_SAFE_INTEGER);
  for (const price of ['90071992547409.92', '1e2', '-1', '1.000', '1.', '.5', ' 1', [], null])
    assert.throws(() => parseSalePriceCents(price), {code: 'INVALID_PRICE'});
  const products = [['2', '零'], ['10', '01']];
  const skus = [['21', 'a', '零', 50, false], ['12', 'b', '01', 3, true]];
  const canonical = '[[["10","01"],["2","零"]],[["12","b","01",3,true],["21","a","零",50,false]]]';
  assert.equal(await computeInventorySha256(products, skus), createHash('sha256').update(canonical).digest('hex'));
  assert.equal(products[0][0], '2');
  assert.equal(skus[0][0], '21');
  await assert.rejects(computeInventorySha256(products, [['1', 'a', 'x', 0, true]]), {code: 'INVENTORY_CHANGED'});
  for (const extra of [['1', '零'], ['10', 'x']])
    await assert.rejects(computeInventorySha256([...products, extra], skus), {code: 'INVENTORY_DUPLICATE'});
  for (const extra of [['21', 'c'], ['11', 'b']])
    await assert.rejects(computeInventorySha256(products, [...skus, extra]), {code: 'INVENTORY_DUPLICATE'});
});

function page(list, pageSize, page = 1, totalCount = list.length) {
  return {list, paginator: {pageSize, page, totalCount, totalPages: Math.ceil(totalCount / pageSize)}};
}

test('pagination drift, cancellation and single retry with identity check', async () => {
  let attempts = 0, operator = 7;
  const client = {
    store: () => ({id: 22, name: 'Bape商城'}), user: () => ({id: operator}),
    items: n => page(Array.from({length: 100}, (_, i) => ({id: i + 1, code: String(i)})), 100, n, n === 1 ? 201 : 200),
    prices: () => { attempts++; throw Object.assign(Error(), {code: 'GATEWAY_TIMEOUT'}); },
  };
  await assert.rejects(collectFullInventory(client), {code: 'INVENTORY_CHANGED'});
  await assert.rejects(collectFullInventory(client, {signal: AbortSignal.abort()}), {name: 'AbortError'});
  client.items = () => page([], 100);
  await assert.rejects(collectFullInventory(client), {code: 'GATEWAY_TIMEOUT'});
  assert.equal(attempts, 2);
  const prices = client.prices;
  client.prices = () => { operator++; return prices(); };
  await assert.rejects(collectFullInventory(client), {code: 'OPERATOR_CHANGED'});
  assert.equal(attempts, 3);
});

test('history window spans pages, Beijing time, strict status and ambiguous matches', async () => {
  const submittedAfterMs = Date.parse('2026-12-26T02:00:00Z');
  const record = {id: 8, userId: 3, storeId: 22, eventType: 102, queryContent: '{"storeId":22,"type":2}',
    createTime: '2026-12-26 09:59:00', eventStatus: 3, fileResult: true};
  const history = n => page(Array.from({length: 10}, (_, i) => ({...record, id: n * 10 + i,
    createTime: n === 1 ? record.createTime : '2026-12-26 09:58:59'})), 10, n, 30);
  assert.equal((await readHistory({history}, submittedAfterMs)).length, 20);
  const match = records => matchExportHistory(records, {operatorId: '3', baselineIds: ['7'], submittedAfterMs});
  const ignored = [{id: 7}, {userId: 4}, {storeId: 5}, {eventType: 1}, {queryContent: 'bad'},
    {queryContent: '{"storeId":22,"type":1}'}, {createTime: '2026-12-26 09:58:59'}];
  assert.deepEqual(match(ignored.map(change => ({...record, ...change}))), {state: 'PENDING'});
  assert.equal(match([record]).state, 'COMPLETE');
  assert.equal(match([record, {...record, id: 9}]).state, 'AMBIGUOUS');
  assert.equal(match([{...record, fileResult: false}]).state, 'FAILED');
  assert.equal(match([{...record, eventStatus: 4}]).state, 'FAILED');
  assert.equal(match([{...record, eventStatus: 2}]).state, 'PENDING');
});

test('transfer digest, immutable bytes, chunk bounds, operator isolation, release and expiry', async () => {
  const bytes = new Uint8Array(1048577);
  bytes.set([80, 75]);
  const store = createTransferStore();
  const handle = await store.put(bytes, '3');
  assert.equal(handle.sha256, createHash('sha256').update(bytes).digest('hex'));
  bytes[0] = 0;
  const {transferId} = handle;
  assert.equal(base64ToBytes(store.readChunk(transferId, 0, '3').dataBase64)[0], 80);
  assert.equal(base64ToBytes(store.readChunk(transferId, 1, '3').dataBase64).length, 1);
  assert.throws(() => store.readChunk(transferId, 0, '4'), {code: 'OPERATOR_CHANGED'});
  for (const index of [-1, 0.5, 2]) assert.throws(() => store.readChunk(transferId, index, '3'), {code: 'INVALID_CHUNK'});
  store.release(transferId);
  assert.throws(() => store.readChunk(transferId, 0), {code: 'TRANSFER_EXPIRED'});
  const short = createTransferStore({ttlMs: 3, maxBytes: 22});
  bytes[0] = 80;
  await assert.rejects(short.put(bytes), {code: 'INVALID_ZIP'});
  const expired = await short.put(bytes.slice(0, 22));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.throws(() => short.readChunk(expired.transferId, 0), {code: 'TRANSFER_EXPIRED'});
});

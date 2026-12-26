import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WEISAS_ORIGIN, LOGIN_EXPIRED_CODES, collectMiniChannel, createMiniWeisasClient,
  parseWeisasResponse, readWeisasAuthorization, verifyMiniIdentity
} from '../weisas-api.mjs';

const code = '1105678', expectedShopId = '118';
const auth = 'test-only-header';
const storage = {getItem(key) {
  assert.equal(key, globalThis.btoa("Authorization"));
  return btoa(JSON.stringify(auth));
}};

function pages(page, total, list) {
  return {paginator: {page, totalCount: total, totalPages: Math.ceil(total / 100)}, list};
}

function fixture(change = () => {}, codes = [code]) {
  const calls = [];
  const client = createMiniWeisasClient({origin: WEISAS_ORIGIN, storage, async fetchImpl(url, init) {
    assert.equal(init.headers.Authorization, auth);
    assert.equal(init.mode, 'same-origin');
    assert.equal(init.credentials, 'include');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, 'error');
    const path = url.slice(WEISAS_ORIGIN.length);
    const body = init.body && JSON.parse(init.body);
    const page = body?.page;
    let data;
    switch (path) {
      case '/api/admin/v1/store/detail':
        data = {id: 118, name: '官方商城', status: 1};
        break;
      case '/api/admin/v1/user/info?appId=1':
        data = {id: 12};
        break;
      case '/api/admin/v1/item/list':
        assert.deepEqual(body, {page, pageSize: 100, orderList: [{property: 'id', direction: 'DESC'}], listStatus: '2'});
        data = pages(page, 101, Array.from({length: page === 1 ? 100 : 1}, (_, i) => ({
          id: 101 - (page - 1) * 100 - i, code, status: 3, skuIdList: [55]
        })));
        break;
      case '/api/storeprice/list.json':
        assert.ok(codes.includes(body.skuCode));
        assert.deepEqual(body, {page, pageSize: 100, skuCode: body.skuCode});
        data = pages(page, 1, [{itemId: 1, itemCode: code, skuId: 55, skuCode: body.skuCode,
          skuStatus: 1, itemName: '面霜', storeSalePrice: '12.34', extra: auth}]);
        break;
      default: assert.fail('unexpected request');
    }
    assert.equal(init.method, body ? 'POST' : 'GET');
    change(data, calls.length, path);
    calls.push(path);
    return Response.json({statusCode: '100010', data, extra: auth});
  }});
  return {client, calls, run: () => collectMiniChannel({client, expectedShopId, codes})};
}

test('all five expired session codes require login, including numeric responses', () => {
  const expired = ['110101', '110302', '110303', '110304', '999998'];
  assert.deepEqual(LOGIN_EXPIRED_CODES, new Set(expired));
  for (const statusCode of expired) {
    assert.throws(() => parseWeisasResponse(200, {statusCode}), {code: 'LOGIN'});
    assert.throws(() => parseWeisasResponse(200, {statusCode: Number(statusCode)}), {code: 'LOGIN'});
  }
  assert.throws(() => parseWeisasResponse(200, {statusCode: '110305'}), {code: 'ACCESS'});
});

test('only a decoded, non-blank single line can be used as a header', async () => {
  for (const value of [' ', 'bad\r\nline', '\nabc', null, {}, 1]) {
    assert.equal(readWeisasAuthorization({getItem: () => btoa(JSON.stringify(value))}), '');
  }
  assert.equal(readWeisasAuthorization({getItem() { throw Error(); }}), '');
  let called = false;
  const client = createMiniWeisasClient({origin: 'https://example.invalid', storage,
    fetchImpl: () => { called = true; }});
  await assert.rejects(verifyMiniIdentity(client, expectedShopId), {code: 'ACCESS'});
  assert.equal(called, false);
});

test('two complete passes preserve pagination but drop response extras and operator data', async () => {
  const {run, calls} = fixture();
  const result = await run();
  assert.equal(calls.length, 10);
  assert.deepEqual(calls.slice(0, 5), calls.slice(5));
  assert.deepEqual(result.before.map(p => p.rows.length), [100, 1]);
  assert.deepEqual(result.queries_after, result.queries);
  assert.equal(result.queries[0].pages[0].rows[0].store_sale_price, '12.34');
  assert.doesNotMatch(JSON.stringify(result), /extra|operator|test-only-header/);
});

test('overlapping fuzzy results keep page boundaries and expose only exact names and prices', async () => {
  const longer = code + '1';
  const {run} = fixture((data, _, path) => {
    if (path !== '/api/storeprice/list.json') return;
    const row = data.list[0];
    const sibling = {...row, itemId: 2, skuCode: longer, itemName: '面膜', storeSalePrice: 18};
    const shared = {itemId: 3, itemCode: code, skuId: 55, skuCode: longer + '2', skuStatus: 1};
    const list = row.skuCode === code ? [shared, sibling, row] : [shared, sibling];
    Object.assign(data, pages(1, list.length, list));
  }, [code, longer]);
  const {queries, queries_after} = await run();
  assert.deepEqual(queries_after, queries);
  assert.deepEqual(queries.map(q => [q.code, q.pages[0].total]), [[code, 3], [longer, 2]]);
  const [first, second] = queries.map(q => q.pages[0].rows);
  assert.deepEqual(first[0], {item_id: 3, item_code: code, sku_id: 55, sku_code: longer + '2',
    sku_status: 1, name: '', store_sale_price: null});
  assert.deepEqual(second[0], first[0]);
  assert.deepEqual(first[1], {...second[1], name: '', store_sale_price: null});
  assert.equal(first[2].store_sale_price, '12.34');
  assert.equal(second[1].name, '面膜');
  assert.equal(second[1].store_sale_price, '18');
});

test('rejects a repeated fuzzy pair across pages and a repeated exact pair across codes', async () => {
  const duplicatePage = fixture((data, _, path) => {
    if (path !== '/api/storeprice/list.json') return;
    const {page} = data.paginator;
    const row = {...data.list[0], skuCode: code + '9'};
    const list = page === 1 ? Array.from({length: 100}, (_, i) => ({...row, itemId: i + 1})) : [row];
    Object.assign(data, pages(page, 101, list));
  });
  await assert.rejects(duplicatePage.run(), {code: 'FORMAT'});
  assert.equal(duplicatePage.calls.length, 6);
  const duplicateExact = fixture(undefined, [code, code + '1']);
  await assert.rejects(duplicateExact.run(), {code: 'FORMAT'});
  assert.equal(duplicateExact.calls.length, 6);
});

test('rejects truncated or drifting pages, duplicate IDs, price and operator changes', async () => {
  const cases = [
    [2, d => d.list.pop(), 'FORMAT'],
    [3, d => { d.paginator.totalCount++; }, 'FORMAT'],
    [3, d => { d.list[0].id = 101; }, 'FORMAT'],
    [4, d => { d.list[0].skuCode = Number(code); }, 'FORMAT'],
    [4, d => { d.list[0].itemName = ' '; }, 'FORMAT'],
    [4, d => { d.list[0].storeSalePrice = '12.345'; }, 'FORMAT'],
    [4, d => { Object.assign(d.list[0], {skuCode: code + '9', skuStatus: '1'}); }, 'FORMAT'],
    [5, d => { d.id++; }, 'SHOP'],
    [6, d => { d.id++; }, 'OPERATOR_CHANGED'],
    [7, d => { d.list[0].status++; }, 'DRIFT'],
    [9, d => { d.list[0].storeSalePrice = '44.00'; }, 'DRIFT'],
    [9, d => { d.list[0].skuCode = code + '9'; }, 'DRIFT']
  ];
  for (const [index, mutate, reason] of cases) {
    const {run, calls} = fixture((data, n) => { if (n === index) mutate(data); });
    await assert.rejects(run(), {code: reason});
    assert.equal(calls.length, index + 1);
  }
});

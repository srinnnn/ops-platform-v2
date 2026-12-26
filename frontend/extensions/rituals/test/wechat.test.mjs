import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WECHAT_ORIGIN, WECHAT_GOODS_PATH, collectWechatChannel, createWechatClient, parseRetryAfter,
  classifyWechatFailure, readBizMagicFromCookie
} from '../wechat-api.mjs';

const shop = {id: 'wx1234567890abcdef', name: '旗舰店'};
const codes = ['1105678', '1105679', '1105680'];
const config = {origin: WECHAT_ORIGIN, pathname: WECHAT_GOODS_PATH, cookieReader: () => 'biz_magic=local%2Bonly'};
const options = {expectedShopId: shop.id, codes, verifyAccount: async () => shop, sleepFn: async () => {}};
const product = (id, price = 99) => ({
  productId: String(id), title: '面霜', status: 5, skuIdList: {skuIds: ['222']},
  skuList: [{skuId: '222', skuSnapId: 'snap', price}], extra: 'local+only'
});
const detail = (id, price = 99) => ({
  skuKey: {productKey: {productId: String(id)}, skuId: '222', skuSnapId: 'snap'}, status: 5,
  productSkuInfo: {skuCode: codes[0], salePrice: price, extra: 'local+only'}
});
const results = (productList, totalNum = productList.length) =>
  Response.json({ret: 0, success: true, productList, totalNum});

test('serial reads use the previous duration, reproduce batches and request duplicated products once', async () => {
  let busy = false, clock = 0, checks = 0;
  const searches = [], details = [], sleeps = [];
  const client = createWechatClient({...config, async fetchImpl(url, init) {
    assert.equal(busy, false);
    busy = true;
    await Promise.resolve();
    busy = false;
    clock += searches.length ? 2500 : 8.2;
    const {origin, pathname, searchParams} = new URL(url);
    assert.equal(origin, WECHAT_ORIGIN);
    assert.equal(init.headers.biz_magic, 'local+only');
    assert.equal(init.mode, 'same-origin');
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    assert.equal(searchParams.get('token'), '');
    assert.equal(searchParams.get('lang'), 'zh_CN');
    if (init.method === 'GET') {
      assert.equal(pathname, '/shop-faas/mmchannelstradeproductcore/cgi/goods/searchProduct');
      assert.equal(searchParams.get('pageSize'), '20');
      assert.equal(searchParams.get('pageNum'), '1');
      const batch = searchParams.get('spuCode');
      searches.push(batch);
      return results(batch.includes(',') ? [product(1), product(2)] : [product(2)]);
    }
    assert.equal(pathname, '/shop-faas/mmecnodeproductlist/cgi/goods/getProductSkusPreview');
    const {productId, skuSnapKeys} = JSON.parse(init.body);
    assert.deepEqual(skuSnapKeys, [{skuId: '222', snapId: 'snap'}]);
    details.push(productId);
    return Response.json({code: 0, skus: [detail(productId)]});
  }});
  const result = await collectWechatChannel({...options, client, nowFn: () => clock,
    verifyAccount: async () => { checks++; return {...shop, extra: 'local+only'}; },
    sleepFn: async ms => { sleeps.push(ms); }});
  assert.equal(checks, 3);
  assert.deepEqual(sleeps, [1009, 3000, 3000, 3000, 3000]);
  assert.deepEqual(searches, ['1105678,1105679', '1105680', '1105678,1105679', '1105680']);
  assert.deepEqual(details, ['1', '2']);
  assert.deepEqual(result.search_batches[1], {codes: [codes[2]],
    before: [{page: 1, total: 1, ids: ['2']}], after: [{page: 1, total: 1, ids: ['2']}]});
  assert.deepEqual(result.before, result.after);
  assert.doesNotMatch(JSON.stringify(result), /extra|local\+only/);
});

test('validates Retry-After, cookie decoding and fixed error categories', () => {
  const now = 1700000000000;
  for (const header of ['-1', '1.5', '1 day', '', '1e3', '0', '999999999999999999', new Date(now).toUTCString()])
    assert.equal(parseRetryAfter(header, now), null);
  assert.equal(parseRetryAfter(new Date(now + 5000).toUTCString(), now), now + 5000);
  assert.equal(parseRetryAfter(' 23 ', now), now + 23000);
  assert.equal(readBizMagicFromCookie('abc=1; biz_magic=abc%3D%3D'), 'abc==');
  for (const cookie of ['biz_magic=bad%0Dline', 'old_biz_magic=s', 'biz_magic=%z'])
    assert.equal(readBizMagicFromCookie(cookie), '');
  for (const [status, issue] of [[401, 'AUTH'], [403, 'FORBIDDEN'], [429, 'RATE'], [502, 'SERVICE'], [301, 'HTTP']])
    assert.equal(classifyWechatFailure('details', status).issue, issue);
});

test('refusal, malformed data and network failure stop immediately without exposing diagnostics', async () => {
  const cases = [
    [() => new Response(null, {status: 429, headers: {'Retry-After': '45'}}), 'LIMIT', 'RATE'],
    [() => new Response(null, {status: 403, headers: {'Retry-After': '45'}}), 'ACCESS', 'FORBIDDEN'],
    [() => new Response('local+only'), 'ACCESS', 'FORMAT'],
    [() => Response.json({ret: 0, success: false}), 'ACCESS', 'BUSINESS'],
    [() => Response.json({ret: 3, msg: 'local+only'}), 'ACCESS', 'BUSINESS'],
    [() => { throw new TypeError('local+only'); }, 'ACCESS', 'NETWORK'],
    [() => { throw new DOMException('local+only', 'TimeoutError'); }, 'ACCESS', 'TIMEOUT'],
    [() => results([product(1)], 2), 'ACCESS', 'FORMAT'],
    [() => results([product(1), product(1)]), 'ACCESS', 'FORMAT']
  ];
  for (const [response, code, issue] of cases) {
    let count = 0;
    const client = createWechatClient({...config, async fetchImpl() { count++; return response(); }});
    await assert.rejects(collectWechatChannel({...options, client}), error => {
      assert.equal(error.stage, 'products');
      assert.equal(error.code, code);
      assert.equal(error.issue, issue);
      if (issue === 'RATE' || issue === 'FORBIDDEN') assert.ok(error.retryAt > Date.now());
      assert.doesNotMatch(error.message + JSON.stringify(error), /local\+only/);
      return true;
    });
    assert.equal(count, 1);
  }
});

test('price drift, SKU snapshot drift and account changes block the capture', async () => {
  for (const stage of ['details', 'products', 'account']) {
    let calls = 0, checks = 0;
    const client = createWechatClient({...config, async fetchImpl() {
      calls++;
      if (calls === 2) return Response.json({code: 0, skus: [detail(1, stage === 'details' ? 100 : 99)]});
      return results([product(1, calls === 3 ? 105 : 99)]);
    }});
    const verifyAccount = async () => ++checks === 2 && stage === 'account' ? {...shop, name: '另一家店'} : shop;
    await assert.rejects(collectWechatChannel({...options, codes: [codes[0]], client, verifyAccount}), {stage});
    assert.equal(calls, stage === 'products' ? 3 : 2);
  }
});

test('reads each search page twice and rejects a duplicate on the last page', async () => {
  for (const duplicate of [false, true]) {
    const pages = [];
    let details = 0;
    const client = createWechatClient({...config, async fetchImpl(url, init) {
      if (init.method === 'POST') {
        details++;
        return Response.json({code: 0, skus: [detail(JSON.parse(init.body).productId)]});
      }
      const page = Number(new URL(url).searchParams.get('pageNum'));
      pages.push(page);
      const rows = page === 1 ? Array.from({length: 20}, (_, i) => product(i + 1)) : [product(duplicate ? 1 : 21)];
      return results(rows, 21);
    }});
    const capture = collectWechatChannel({...options, client, codes: [codes[0]]});
    if (duplicate) {
      await assert.rejects(capture, {issue: 'FORMAT'});
      assert.equal(details, 0);
    } else {
      const result = await capture;
      assert.deepEqual(pages, [1, 2, 1, 2]);
      assert.equal(details, 21);
      assert.deepEqual(result.before.map(p => p.rows.length), [20, 1]);
      assert.deepEqual(result.search_batches[0].after[1], {page: 2, total: 21, ids: ['21']});
    }
  }
});

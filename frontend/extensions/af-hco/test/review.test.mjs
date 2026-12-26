import test from 'node:test';
import assert from 'node:assert/strict';
import {collectReview} from '../review.mjs';
import {listUrl, productUrl} from '../pioneer-api.mjs';
import {verifyProducts} from '../async-verify.mjs';

const now = () => Date.parse('2026-12-22T10:00:00+08:00');
const close = '2026-12-22 09:59:59 +0800';
function fixture(brand = 'ANF', count = 1) {
  const shop = brand + '0S01';
  const rows = Array.from({length: count}, (_, i) => ({
    bizId: 'P' + i, cusServiceId: 'P' + i, limitStoreCodes: [shop], status: 2,
    finalStatus: 6, promotionType: 2, subType: 'ITEM_ACTIVITY',
    beginTime: '2026-12-21 00:00:00 +0800', endTime: '2026-12-25 23:59:59 +0800'
  }));
  const details = rows.map(row => ({
    tenantCode: 'ANF',
    baseInfo: {...row, storeCode: shop, beginTime: row.beginTime.slice(0, 19), endTime: row.endTime.slice(0, 19),
      displayTag: '001', sharable: true, shareType: 'PRICE', lastModifyTime: row.beginTime,
      extensionInfo: JSON.stringify({rangeType: 'SELECTOR', excludeBrandSkuCode: [], excludeExternalSkuCode: [],
        excludeOriginSpuCode: [], excludeSpuCode: [], selectedExcludeSpuCode: [], showExcludeFilter: false,
        filterExcludeSpu: false})},
    baseLimit: {limitStoreCode: true, storeCode: shop, stores: [{storeCode: shop}], limitAll: false,
      limitCategory: true, categories: [{categoryCode: 'a'.repeat(24)}],
      displayRange: ['specify_category'], excludeItems: {}}
  }));
  const offsets = [];
  const api = {
    async detail(id) { return details[Number(id.slice(1))]; },
    async request(url, body) {
      if (url === listUrl) {
        const {offset, size} = body.pageParam;
        assert.deepEqual(body.searchParam.storeCodes, [shop]);
        return {success: true, data: {total: rows.length, content: rows.slice(offset, offset + size)}};
      }
      assert.equal(url, productUrl);
      assert.deepEqual(body.storeCode, [shop]);
      assert.equal(body.conditionRoot.conditions[0].conditions[0].conditions[0].key, 'categoryList.code');
      offsets.push(body.offset);
      return {success: true, data: products(body.offset)};
    }
  };
  const run = options => collectReview({brand, activityId: 'P0', api, now, ...options});
  return {rows, details, api, run, offsets};
}

function products(offset) {
  const results = Array.from({length: Math.min(100, 201 - offset)}, (_, i) =>
    ({spuCode: String(offset + i).padStart(6, '0')}));
  return {count: 201, results};
}

test('HCO 分页复读、保留前导零和完整扫描，同范围复用商品', async () => {
  const {rows, run, offsets, details} = fixture('HCO', 52);
  for (const row of rows.slice(3)) row.status = 4;
  details[2].baseInfo.extensionInfo = JSON.stringify({rangeType: 'ALL', filterExcludeSpu: false});
  Object.assign(details[2].baseLimit, {limitCategory: false, limitAll: true, categories: [], displayRange: ['all_product']});
  const progress = [];
  const result = await run({onProgress: p => progress.push(p.read)});
  assert.deepEqual(progress, [100, 200, 201]);
  assert.equal(result.shop_id, 'HCO0S01');
  assert.equal(result.evidence.scan.length, 52);
  assert.equal(result.evidence.target.cus_service_id, 'P0');
  assert.deepEqual(result.evidence.peers.map(p => p.cus_service_id), ['P1', 'P2']);
  assert.equal(result.evidence.scan.find(p => p.id === 'P51').cus_service_id, 'P51');
  assert.equal(result.evidence.checked_at, '2026-12-22 10:00:00');
  assert.equal(result.evidence.peers.length, 2);
  assert.equal(result.evidence.peers[0].codes[0], '000000');
  assert.equal(result.evidence.peers[1].all_products, true);
  assert.equal(result.pages[1].codes[0], '000100');
  assert.deepEqual(result.last_codes, ['000200']);
  assert.deepEqual(offsets, [0, 100, 200, 0, 200]);
});

test('定时关闭按秒生效，单侧、编号冲突和详情截止不同均保留待核', async () => {
  const {rows, details, run} = fixture('ANF', 6);
  rows[1].timingEndTime = details[1].baseInfo.timingEndTime = close;
  rows[2].timingEndTime = close;
  rows[3].cusServiceId = 'P99';
  details[4].baseInfo.endTime = '2026-12-22 09:59:59';
  rows[5].timingEndTime = details[5].baseInfo.timingEndTime = '2026-12-22 10:00:00 +0800';
  const {evidence} = await run();
  assert.deepEqual(evidence.peers.map(p => p.id), ['P2', 'P3', 'P4', 'P5']);
  assert.equal(evidence.scan[1].end, '2026-12-22 09:59:59');
  assert.equal(evidence.scan[3].cus_service_id, 'P99');
  assert.equal(evidence.peers[1].cus_service_id, 'P3');
  for (const peer of evidence.peers.slice(0, 3)) assert.equal(peer.deadline_status, 'UNCONFIRMED');
  assert.equal(evidence.peers[3].deadline_status, 'SCHEDULED_CLOSE_CONFIRMED');
  rows[0].timingEndTime = details[0].baseInfo.timingEndTime = close;
  await assert.rejects(run(), /过期/);
  details[0].baseInfo.cusServiceId = 'P9';
  const {target, scan} = (await run()).evidence;
  assert.equal(target.reason, 'ID_MISMATCH');
  assert.equal(target.cus_service_id, 'P9');
  assert.equal(scan[0].cus_service_id, 'P0');
});

test('定时关闭缺少任一侧编号时保留待核，缺失或非字符串编号不以活动编号补齐', async () => {
  const {rows, details, run} = fixture('ANF', 4);
  for (const [i, row] of rows.entries()) row.timingEndTime = details[i].baseInfo.timingEndTime = close;
  delete rows[0].cusServiceId;
  delete details[0].baseInfo.cusServiceId;
  delete rows[1].cusServiceId;
  delete details[2].baseInfo.cusServiceId;
  rows[3].cusServiceId = details[3].baseInfo.cusServiceId = 3;

  const {evidence: {target, peers, scan}} = await run();
  assert.deepEqual(peers.map(p => p.id), ['P1', 'P2', 'P3']);
  for (const item of [target, ...peers, ...scan]) assert.equal(item.deadline_status, 'UNCONFIRMED');
  for (const item of [target, scan[0], peers[1], peers[2], scan[3]]) {
    assert.equal(Object.hasOwn(item, 'cus_service_id'), false);
  }
  assert.equal(peers[0].cus_service_id, 'P1');
  assert.equal(scan[1].cus_service_id, 'P1');
  assert.equal(scan[2].cus_service_id, 'P2');
});

test('禁止用不完整列表、错误店铺和未经确认的商品范围查询商品', async () => {
  for (const change of [
    ({rows}) => { rows[1].bizId = 'P0'; },
    ({rows}) => { rows[0].limitStoreCodes = ['HCO0S01']; },
    ({details}) => { details[0].baseLimit.stores = []; },
    ({details}) => { details[0].baseLimit.excludeItems.excludeSpuCode = ['0001']; },
    ({details}) => { details[0].baseLimit.categories = [{categoryId: 'a|b'}]; },
    ({details}) => { details[0].baseLimit.limitProduct = true; },
    ({details}) => { details[0].baseInfo.extensionInfo = '{}'; },
    ({details}) => { details[0].baseLimit.fullSeniorAttributes = '{"conditionType":"0","condiGroups":[1]}'; },
    ({api}) => { api.request = async () => ({success: true, data: {total: 1, content: []}}); }
  ]) {
    const f = fixture('ANF', 2);
    change(f);
    await assert.rejects(f.run());
    assert.deepEqual(f.offsets, []);
  }
});

test('列表翻页总数不稳定或任一快照变化都停止', async () => {
  const f = fixture('ANF', 51);
  const read = f.api.request;
  f.api.request = async (...args) => {
    const response = await read(...args);
    f.rows.pop();
    return response;
  };
  await assert.rejects(f.run(), /总数/);
  for (const change of [
    ({rows}) => { rows[1].cusServiceId = 'P7'; },
    ({details}) => { details[1].baseInfo.timingEndTime = close; },
    ({details}) => { details[0].baseInfo.lastModifyTime = close; },
    ({details}) => { details[1].baseLimit.categories[0].categoryCode = 'b'.repeat(24); }
  ]) {
    const other = fixture('ANF', 2);
    await assert.rejects(other.run({onProgress: () => change(other)}), /变化/);
  }
});

test('商品缺页、总数变化、跨页重复、非文本和首尾任一变化均拦截', async () => {
  for (const [at, change] of [
    [1, data => data.results.pop()], [2, data => data.count++],
    [2, data => { data.results[0].spuCode = '000001'; }],
    [1, data => { data.results[0].spuCode = 1; }],
    [4, data => data.results.reverse()], [5, data => { data.results[0].spuCode = '999'; }]
  ]) {
    let calls = 0;
    await assert.rejects(verifyProducts(async offset => {
      const data = products(offset);
      if (++calls === at) change(data);
      return data;
    }), /商品/);
  }
});

test('取消或 UTF-8 回传超限时不返回部分结果', async () => {
  const {run, offsets, details} = fixture();
  const controller = new AbortController();
  await assert.rejects(run({signal: controller.signal, onProgress: () => controller.abort()}), {name: 'AbortError'});
  assert.deepEqual(offsets, [0]);
  details[0].baseInfo.displayTag = '测'.repeat(1500000);
  await assert.rejects(run(), /4 MB/);
});

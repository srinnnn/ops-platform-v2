import assert from 'node:assert/strict';
import {test} from 'node:test';
import './extension/activity-list.js';

const list = globalThis.listPromotions;
const shop = 'HCO0S01';
function page(total, offset = 0, store = shop) {
  const content = Array.from({length: Math.min(50, total - offset)}, (_, i) => ({
    bizId: 'P' + (1 + offset + i), beginTime: '2026-12-04 00:00:00 +0800',
    endTime: '2026-12-10 23:59:59 +0800', status: 2,
    finalStatus: 6, limitStoreCodes: [store], subType: 'ITEM_ACTIVITY', promotionType: 2
  }));
  return {success: true, data: {total, content}};
}

test('按 50 条连续读取同店活动，保留原始状态，不返回无关字段', async () => {
  const offsets = [];
  const signal = new AbortController().signal;
  const result = await list({shop, signal, request: async (url, body, received) => {
    assert.equal(received, signal);
    assert.equal(url, 'https://unexapi.baozun.com/promotion-engine-operation/promotion/list');
    const offset = offsets.length * 50;
    assert.deepEqual(body, {
      i18nParam: {}, pageParam: {offset, size: 50, sort: []},
      searchParam: {
        subTypes: ['ITEM_ACTIVITY', 'BINDING_ACTIVITY', 'FULL_FREE_ACTIVITY', 'OPTIONALLY_ACTIVITY',
          'EXCHANGE_ACTIVITY', 'SINGLE_PRODUCT_ACTIVITY', 'CARRIAGE_ACTIVITY', 'LINEATION_ACTIVITY'],
        beginTime: {}, createTime: {}, endTime: {}, storeCodes: [shop]
      }, tenantCode: 'ANF'
    });
    offsets.push(offset);
    const response = page(101, offset);
    Object.assign(response.data.content[0], {extra: 'omit', status: 4, finalStatus: 99, subType: 'CARRIAGE_ACTIVITY'});
    return response;
  }});
  assert.deepEqual(offsets, [0, 50, 100]);
  assert.deepEqual(result.map(row => row.bizId), Array.from({length:101}, (_, i) => 'P' + (i + 1)));
  assert.deepEqual(result[0], {...page(1).data.content[0], status: 4, finalStatus: 99, subType: 'CARRIAGE_ACTIVITY'});
  assert.deepEqual(result[1], page(2).data.content[1]);
});

for (const total of [0, 1, 50, 100]) {
  test('AF 活动列表条数边界 ' + total, async () => {
    const store = 'ANF0S01';
    let calls = 0;
    const rows = await list({shop: store, request: (_, body) => {
      calls++;
      assert.deepEqual(body.searchParam.storeCodes, [store]);
      return page(total, body.pageParam.offset, store);
    }});
    assert.equal(rows.length, total);
    assert.equal(calls, Math.max(1, Math.ceil(total / 50)));
  });
}

test('未知、缺失、混合及异店范围均不返回活动', async () => {
  await assert.rejects(list({shop: 'ANF', request: assert.fail}), /店铺/);
  for (const codes of [undefined, [], ['ANF0S01'], [shop, 'ANF0S01']]) {
    const response = page(2);
    response.data.content[1].limitStoreCodes = codes;
    await assert.rejects(list({shop, request: () => response}), /店铺/);
  }
});

test('第二页失败、空缺、总量改变或跨页重号，整次停止', async () => {
  for (const change of [
    r => { r.success = false; },
    r => { r.data.content.pop(); },
    r => { r.data.total++; },
    r => { r.data.content[0].bizId = 'P4'; }
  ]) {
    let calls = 0;
    await assert.rejects(list({shop, request: (_, body) => {
      const response = page(103, body.pageParam.offset);
      if (++calls === 2) change(response);
      return response;
    }}), /活动/);
    assert.equal(calls, 2);
  }
});

test('runningState 不改变 Pioneer 状态，缺失的对照状态保留给中台复核', async () => {
  const response = page(5);
  const rows = response.data.content;
  rows[0].runningState = 'false';
  rows[1].runningState = true;
  rows[2].runningState = false;
  rows[3].finalStatus = 20;
  delete rows[4].finalStatus;
  const result = await list({shop, activityId: 'P1', request: () => response});
  assert.deepEqual(result.map(row => row.finalStatus), [6, 6, 6, 20, null]);
  assert.equal(result.some(row => 'runningState' in row), false);
});

test('拒绝错误时间、结束早于开始或缺失状态', async () => {
  for (const change of [{beginTime: '2026-11-31 00:00:00 +0800'}, {endTime: '2026-11-01 01:00:00 +0800'},
    {status: '2'}, {finalStatus: null}]) {
    const response = page(1);
    Object.assign(response.data.content[0], change);
    await assert.rejects(list({shop, request: () => response}), /有效期/);
  }
});

test('取消后不再获取下一页', async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(list({shop, signal: controller.signal, request: () => {
    calls++;
    controller.abort();
    return page(51);
  }}), {name: 'AbortError'});
  assert.equal(calls, 1);
});

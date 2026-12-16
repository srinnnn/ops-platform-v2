import test from 'node:test';
import assert from 'node:assert/strict';
import './extension/async-verify.js';

const hco = {brand: 'HCO', activityId: 'P33659', shop: 'HCO0S01'};
const anf = {brand: 'ANF', activityId: 'P123', shop: 'ANF0S01'};
const codes = (start, length) => Array.from({length}, (_, i) => 'SPU' + (start + i));
const first = {number: 1, codes: codes(0, 100), total: 101};
const last = {number: 2, codes: ['SPU100'], total: 101};
const boundary = {total: 101, first_codes: first.codes, last_codes: last.codes};

test('合成 8137 条按 82 页异步核验，进度只包含已验数据', async () => {
  const progress = [];
  const verifier = createVerifier({...hco, onProgress: p => progress.push(p)});
  const pages = [];
  for (let offset = 0; offset < 8137; offset += 100) {
    const page = {number: pages.length + 1, codes: codes(offset, Math.min(100, 8137 - offset))};
    pages.push(page);
    assert.equal(verifier.push({...page, total: 8137}), undefined);
  }
  assert.deepEqual(progress, []);
  const ends = {total: 8137, first_codes: pages[0].codes, last_codes: pages[81].codes};
  const result = await verifier.finish(ends);
  assert.deepEqual(result, {brand: 'HCO', activity_id: 'P33659', shop_id: 'HCO0S01', pages, ...ends});
  assert.deepEqual(progress, pages.map(p => ({read: Math.min(8137, p.number * 100), total: 8137})));
  assert.throws(() => verifier.push(first), /结束/);
  await assert.rejects(verifier.finish(ends), /结束/);
});

test('AF 单页复制输入，首尾复核不受调用方后续修改影响', async () => {
  const v = createVerifier(anf);
  const list = ['X', 'Y'];
  v.push({number: 1, codes: list, total: 2});
  const done = v.finish({first_codes: list, last_codes: list, total: 2});
  list.reverse();
  assert.deepEqual(await done, {brand: 'ANF', activity_id: 'P123', shop_id: 'ANF0S01', total: 2,
    pages: [{number: 1, codes: ['X', 'Y']}], first_codes: ['X', 'Y'], last_codes: ['X', 'Y']});
});

for (const [name, pages, reason, verified] of [
  ['漏页', [last], /分页/, 0],
  ['重放', [first, first], /分页/, 1],
  ['中间页截断', [{...first, codes: first.codes.slice(1)}], /分页/, 0],
  ['尾页超长', [first, {...last, codes: ['X', 'Y']}], /分页/, 1],
  ['页内重复', [{...first, codes: ['X', 'X'], total: 2}], /重复/, 0],
  ['跨页重复', [first, {...last, codes: ['SPU1']}], /重复/, 1],
  ['新总量', [first, {...last, total: 102}], /总数/, 1],
  ['超过上限', [{...first, total: 100001}], /总数/, 0],
  ['空编号', [first, {...last, codes: ['']}], /编号/, 1],
  ['公式错误', [first, {...last, codes: ['#REF!']}], /编号/, 1],
  ['编号过长', [first, {...last, codes: ['A'.repeat(129)]}], /编号/, 1],
]) {
  test(name + '停止后续核验，下一次入队和完成均报原错', async () => {
    const progress = [];
    const v = createVerifier({...hco, onProgress: p => progress.push(p)});
    for (const page of pages) v.push(page);
    v.push(last);
    await Promise.resolve();
    assert.equal(progress.length, verified);
    assert.throws(() => v.push(last), reason);
    await assert.rejects(v.finish(boundary), reason);
  });
}

test('未读完、总量或首尾顺序变化均不生成结果', async () => {
  for (const change of [{total: 100}, {first_codes: [...first.codes].reverse()}, {last_codes: ['X']}]) {
    const v = createVerifier(hco);
    v.push(first);
    v.push(last);
    await assert.rejects(v.finish({...boundary, ...change}), /首尾|总数/);
  }
  const v = createVerifier(hco);
  v.push(first);
  await assert.rejects(v.finish(boundary), /读完/);
  await assert.rejects(createVerifier(hco).finish(boundary), /读完/);
});

test('店铺或活动不匹配拒绝开始，取消可打断排队中和正在收尾的任务', async () => {
  assert.throws(() => createVerifier({...anf, shop: hco.shop}), /店铺/);
  assert.throws(() => createVerifier({...hco, activityId: '123'}), /活动/);
  for (const manual of [true, false]) {
    const controller = new AbortController();
    const progress = [];
    const v = createVerifier({...anf, signal: controller.signal, onProgress: p => progress.push(p)});
    v.push(first);
    v.push(last);
    const pending = v.finish(boundary);
    if (manual) v.abort();
    else controller.abort();
    await assert.rejects(pending, {name: 'AbortError'});
    assert.deepEqual(progress, []);
    assert.throws(() => v.push(first), {name: 'AbortError'});
  }
});

test('进度处理异常由 finish 交给调用方', async () => {
  const v = createVerifier({...hco, onProgress() { throw Error('进度中断'); }});
  v.push(first);
  v.push(last);
  await assert.rejects(v.finish(boundary), /进度中断/);
});

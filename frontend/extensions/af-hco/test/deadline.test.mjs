import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveScheduledClose, isValidShanghaiOffsetTime, isValidShanghaiWallTime} from '../deadline.mjs';

const start = '2026-12-21 00:00:00';
const end = '2026-12-24 23:59:59';
const offset = wall => wall + ' +0800';
const detail = {bizId: 'P001', cusServiceId: 'P001', beginTime: start, endTime: end};
const row = {...detail, beginTime: offset(start), endTime: offset(end)};
const resolve = (list, info) => resolveScheduledClose({...row, ...list}, {...detail, ...info});

test('北京时区和日历均须精确到秒', () => {
  assert.ok(isValidShanghaiWallTime('2028-02-29 00:00:00'));
  assert.ok(isValidShanghaiOffsetTime(offset(start)));
  for (const invalid of [null, 123, offset(start), '2026-02-29 00:00:00', '2026-04-31 00:00:00',
    '2026-12-21 24:00:00', '2026-12-21 23:59:60', start + '.0', start + ' ']) {
    assert.equal(isValidShanghaiWallTime(invalid), false);
    assert.equal(isValidShanghaiOffsetTime(offset(invalid)), false);
  }
  for (const invalid of [null, start, start + ' +08:00', start + ' +0000', offset(start) + ' ']) {
    assert.equal(isValidShanghaiOffsetTime(invalid), false);
  }
});

test('原截止与定时关闭均含起止当秒，原截止保持不变', () => {
  assert.deepEqual(resolve(), {deadline_status: 'ORIGINAL', effective_end: end, original_end: end, timing_end: null});
  for (const wall of [start, '2026-12-22 10:20:30', end]) {
    const timing = {timingEndTime: offset(wall)};
    assert.deepEqual(resolve(timing, timing), {deadline_status: 'SCHEDULED_CLOSE_CONFIRMED',
      effective_end: wall, original_end: end, timing_end: wall});
  }
});

test('任一侧活动编码不符或详情归属不符，优先返回 ID_MISMATCH', () => {
  for (const [a, b] of [[{cusServiceId: 'P002'}, {}], [{}, {cusServiceId: 'P002'}], [{}, {bizId: 'P002'}]]) {
    assert.deepEqual(resolve(a, b), {deadline_status: 'UNCONFIRMED', reason: 'ID_MISMATCH',
      effective_end: null, original_end: end, timing_end: null});
  }
});

test('单侧、冲突、非法、越界和原始时间不一致均不可推测定时关闭', () => {
  const timing = {timingEndTime: offset(start)};
  const pairs = [[timing, {}], [{}, timing], [timing, {timingEndTime: offset(end)}],
    [{beginTime: offset(end)}, {}], [{endTime: offset(start)}, {}], [timing, {...timing, endTime: start}]];
  for (const timingEndTime of ['', start, offset('2026-12-20 23:59:59'), offset('2026-12-25 00:00:00')]) {
    pairs.push([{timingEndTime}, {timingEndTime}]);
  }
  for (const pair of pairs) {
    const result = resolve(...pair);
    assert.equal(result.deadline_status, 'UNCONFIRMED');
    assert.equal(result.timing_end, null);
    assert.equal(result.effective_end, null);
  }
});

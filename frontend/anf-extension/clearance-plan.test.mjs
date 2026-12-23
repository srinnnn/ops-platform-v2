import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash, webcrypto} from 'node:crypto';
import {verifyFrozenMembers, verifyMergeSources, verifyTargetMembers} from './extension/clearance-plan.mjs';

if (!globalThis.crypto) globalThis.crypto = webcrypto;
const code = n => `KIC_1-2-3-${n}`;
const hash = values => createHash('sha256').update([...values].sort().join('\n')).digest('hex');
const plan = () => {
  const codes = Array.from({length:2001}, (_, i) => code(i));
  return {batches:[codes.slice(0,2000), codes.slice(2000)], member_count:codes.length,
    members_sha256:hash(codes)};
};

test('冻结的 2001 件按 2000、1 保留顺序，目标读回按精确集合核对', async () => {
  const frozen = plan();
  const batches = await verifyFrozenMembers(frozen);
  assert.deepEqual(batches.map(x => x.length), [2000, 1]);
  batches[0][0] = code(99999);
  assert.equal(frozen.batches[0][0], code(0));
  await verifyTargetMembers(frozen, {count:2001, codes:frozen.batches.flat().reverse()});
});

test('成员数量相同但替换、重复、摘要不符或分批超限时停止', async () => {
  const frozen = plan();
  const changed = frozen.batches.flat();
  changed[0] = code(99999);
  await assert.rejects(verifyTargetMembers(frozen, {count:2001, codes:changed}), /CLEARANCE_MEMBERS_MISMATCH/);
  changed[0] = changed[1];
  await assert.rejects(verifyTargetMembers(frozen, {count:2001, codes:changed}), /CLEARANCE_MEMBERS_MISMATCH/);
  await assert.rejects(verifyFrozenMembers({...frozen, members_sha256:'0'.repeat(64)}), /CLEARANCE_MEMBERS_INVALID/);
  await assert.rejects(verifyFrozenMembers({...frozen, batches:[frozen.batches.flat()]}), /CLEARANCE_BATCHES_INVALID/);
  await assert.rejects(verifyTargetMembers(frozen, null), /CLEARANCE_MEMBERS_MISMATCH/);
});

test('合并来源按 ID、名称、数量、成员摘要及店铺通道核对', () => {
  const sources = [{id:'a', name:'来源 A', member_count:2, members_sha256:'a'.repeat(64)},
    {id:'b', name:'来源 B', member_count:1, members_sha256:'b'.repeat(64)}];
  const frozen = {mode:'merge', channel:'unex2', gender:'男', source_categories:sources};
  const observed = {channel:'unex2', gender:'男', sources:sources.map(({member_count,...item}) => ({...item,count:member_count})).reverse()};
  verifyMergeSources(frozen, observed);
  for (const changed of [
    {...observed, channel:'hco'},
    {...observed, sources:[{...observed.sources[0], members_sha256:'c'.repeat(64)}, observed.sources[1]]},
    {...observed, sources:[observed.sources[0], observed.sources[0]]},
    {...observed, sources:[observed.sources[0]]},
  ]) assert.throws(() => verifyMergeSources(frozen, changed), /CLEARANCE_SOURCES_CHANGED/);
});

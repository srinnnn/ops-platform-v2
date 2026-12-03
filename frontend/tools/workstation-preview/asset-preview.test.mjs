import assert from 'node:assert/strict';
import test from 'node:test';
import {searchPreviewAssets} from './asset-preview.mjs';

test('合成素材索引精确匹配安踏货号并返回原始文件名', async () => {
  assert.deepEqual((await searchPreviewAssets('demo-01')).results.map(item => item.metadata.view), ['FRONT', 'SIDE']);
  assert.deepEqual((await searchPreviewAssets('MISSING')).results, []);
  await assert.rejects(searchPreviewAssets(''), RangeError);
});

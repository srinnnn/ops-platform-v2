import assert from 'node:assert/strict';
import test from 'node:test';
import {searchPreviewAssets} from './asset-preview.mjs';

test('合成素材索引精确匹配示例货号并返回原始文件名', async () => {
  const {results} = await searchPreviewAssets('demo-01');
  assert.deepEqual(results.map(item => item.metadata.view), ['FRONT', 'SIDE']);
  assert.deepEqual(results.map(item => item.filename), ['SAMPLE_DEMO-01_FRONT.jpg', 'SAMPLE_DEMO-01_SIDE.jpg']);
  assert.ok(results.every(item => item.metadata.brand_code === 'SAMPLE'));
  assert.deepEqual((await searchPreviewAssets('MISSING')).results, []);
  await assert.rejects(searchPreviewAssets(''), RangeError);
});

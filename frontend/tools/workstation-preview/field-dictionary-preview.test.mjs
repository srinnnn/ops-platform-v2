import test from 'node:test';
import assert from 'node:assert/strict';
import {fieldDictionaryPreview} from './field-dictionary-preview.mjs';
test('each fixture exposes only its own synthetic mappings with an explicit null definition',()=>{
  const biore={brandId:'f394db42f21dc0b14546113c6bad3224',applicationId:'p1-biore-daily-report',authorized:true};
  const anf={brandId:'e4df136a99874a164cf5910e8f8921c9',applicationId:'p1-anf-hco-daily-report',authorized:true};
  const a=fieldDictionaryPreview(biore).body,b=fieldDictionaryPreview(anf).body;
  assert.equal(a.mappings[0].physical_table,'sample_biore_orders');assert.notEqual(a.mappings[0].null_meaning,b.mappings[0].null_meaning);
  assert.equal(a.catalog_sha256,b.catalog_sha256);assert.equal(fieldDictionaryPreview({...anf,authorized:false}).status,403);
  assert.equal(fieldDictionaryPreview({...biore,applicationId:anf.applicationId}).status,403);
  assert.deepEqual(fieldDictionaryPreview({...anf,report:a.mappings[0].report}).body.mappings,[]);
  assert.equal(fieldDictionaryPreview({...biore,catalogVersion:'absent'}).status,404);
});

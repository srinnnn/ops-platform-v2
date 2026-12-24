import test from 'node:test';
import assert from 'node:assert/strict';
import {dictionaryScopes,fieldDictionaryPreview} from './field-dictionary-preview.mjs';
test('each fixture exposes only its own synthetic mappings with an explicit null definition',()=>{
  const payment={brandId:'synthetic-payments',applicationId:'sample-payments',authorized:true};
  const refund={brandId:'synthetic-refunds',applicationId:'sample-refunds',authorized:true};
  const a=fieldDictionaryPreview(payment).body,b=fieldDictionaryPreview(refund).body;
  assert.equal(a.mappings.length,1);
  assert.equal(b.mappings.length,1);
  assert.equal(a.mappings[0].physical_table,'sample_payments');
  assert.equal(b.mappings[0].physical_table,'sample_refunds');
  assert.notEqual(a.mappings[0].null_meaning,b.mappings[0].null_meaning);
  assert.notEqual(a.mappings[0].definition,b.mappings[0].definition);
  assert.equal(a.catalog_sha256,b.catalog_sha256);
  assert.equal(a.catalog_version,b.catalog_version);
  assert.deepEqual(fieldDictionaryPreview({...refund,report:a.mappings[0].report}).body.mappings,[]);
  assert.equal(fieldDictionaryPreview({...payment,catalogVersion:'absent'}).status,404);
});

test('dictionary access requires an explicit grant for the matching application',()=>{
  assert.equal(dictionaryScopes.length,2);
  for (const {brandId,applicationId,report} of dictionaryScopes) {
    const other=dictionaryScopes.find(scope=>scope.brandId!==brandId);
    const scope={brandId,applicationId,report};
    assert.equal(fieldDictionaryPreview(scope).status,403);
    assert.equal(fieldDictionaryPreview({...scope,authorized:false}).status,403);
    assert.equal(fieldDictionaryPreview({...scope,authorized:true,applicationId:other.applicationId}).status,403);
    assert.equal(fieldDictionaryPreview({...scope,authorized:true}).body.mappings[0].report,report);
  }
});

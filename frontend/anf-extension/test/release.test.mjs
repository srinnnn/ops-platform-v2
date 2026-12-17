import test from 'node:test';
import assert from 'node:assert/strict';
import {compareRelease} from '../extension/release.mjs';

test('只提示更新，拒绝降级和同版覆盖，缺少校验信息不能称为最新',()=>{
  const local={version:'1.2.0',source_sha256:'a'.repeat(64)};
  const check=values=>compareRelease(local,{...local,...values},local.version);
  assert.equal(check({}),'current');
  assert.equal(check({version:'1.10.0'}),'newer');
  assert.equal(check({version:'1.1.99'}),'older');
  assert.equal(check({source_sha256:'b'.repeat(64)}),'different');
  assert.equal(check({source_sha256:'bad'}),'unknown');
  assert.equal(check({version:'1.2.1-preview'}),'unknown');
  assert.equal(compareRelease(local,local,'2.0.0'),'unknown');
});

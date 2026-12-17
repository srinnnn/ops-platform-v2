import test from 'node:test';
import assert from 'node:assert/strict';
import {compareRelease} from '../extension/release.mjs';
import manifest from '../extension/manifest.json' with {type:'json'};

test('统一插件接续原活动插件版本，保留开发包的降级保护',()=>{
  const candidate={version:manifest.version,source_sha256:'a'.repeat(64)};
  for(const version of ['0.2.0','0.2.1','1.0.1','1.0.2']){
    const installed={version,source_sha256:'b'.repeat(64)};
    assert.equal(compareRelease(installed,candidate,version), version.startsWith('0.')?'newer':'older');
  }
  assert.equal(compareRelease(candidate,candidate,manifest.version),'current');
});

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

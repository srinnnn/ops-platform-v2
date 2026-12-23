import {test} from 'node:test';
import assert from 'node:assert/strict';
import {captureClearanceSources} from './extension/clearance-source-reader.mjs';

function fixture() {
  const calls=[],scope={brand_id:'brand',channel:'unex2',gender:'男'}, checks=[];
  const tree=[{id:'root',categoryName:'首页专属',status:'VALID',pfSyncStatus:'SYNCED',children:[
    {id:'pool',parentId:'root',categoryName:'清仓活动',status:'VALID',pfSyncStatus:'SYNCED',children:[
      {id:'source',parentId:'pool',categoryName:'1201 新增 男',status:'VALID',pfSyncStatus:'SYNCED'},
      {id:'female',parentId:'pool',categoryName:'1201 新增 女',status:'VALID',pfSyncStatus:'SYNCED'}]}]}];
  const codes=Array.from({length:101},(_,i)=>`KIC_${i+1}-1-1-1`);
  let countReads=0;
  const query=async(path,body)=>{
    calls.push({path,body});
    if(path==='/storeCategory/filterList')return {code:'0',success:true,data:tree};
    if(path==='/salesUnit/count'){countReads++;return {code:0,data:codes.length};}
    if(path==='/salesUnit/list')return {code:0,data:{content:codes.slice((body.page-1)*100,body.page*100).map((itemDocNo,i)=>({id:`item-${body.page}-${i}`,itemDocNo}))}};
    throw Error('unexpected write');
  };
  return {scope,tree,codes,calls,checks,query,check:async()=>checks.push('check'),now:()=>new Date('2026-12-23T12:00:00Z'),
    get countReads(){return countReads;}};
}
test('selects the exact synced gender and paginates only read APIs',async()=>{
  const f=fixture(), result=await captureClearanceSources(f);
  assert.equal(result.categories.length,1);assert.equal(result.categories[0].id,'source');
  assert.deepEqual(result.categories[0].codes,f.codes);assert.equal(f.countReads,3);
  assert.deepEqual(f.calls.map(x=>x.path),['/storeCategory/filterList','/salesUnit/count','/salesUnit/list','/salesUnit/list','/salesUnit/count',
    '/salesUnit/list','/salesUnit/list','/salesUnit/count']);
  assert.equal(f.checks.length,16);
});
test('same-count membership replacement across complete scans fails',async()=>{
  const f=fixture(),query=f.query;let listCalls=0;
  f.query=async(...args)=>{
    const result=await query(...args);
    if(args[0]==='/salesUnit/list' && ++listCalls===3)result.data.content[0]={id:'foreign-id',itemDocNo:'KIC_9999-1-1-1'};
    return result;
  };
  await assert.rejects(captureClearanceSources(f));
});
test('ambiguous gender, unsynced categories and changed count stop capture',async()=>{
  for(const change of [f=>f.tree[0].children[0].children[0].categoryName='1201 新增 男女',
    f=>f.tree[0].children[0].children[0].pfSyncStatus='SYNCING']){
    const f=fixture();change(f);await assert.rejects(captureClearanceSources(f));
    assert.equal(f.calls.some(x=>x.path.includes('salesUnit')),false);
  }
  const f=fixture(), query=f.query;
  f.query=async(...args)=>{const result=await query(...args);if(args[0]==='/salesUnit/count' && f.countReads===2)result.data--;return result;};
  await assert.rejects(captureClearanceSources(f));
});
test('duplicate members, malformed hierarchy and revoked authorization do not yield a snapshot',async()=>{
  const f=fixture(), query=f.query;
  f.query=async(...args)=>{const result=await query(...args);if(args[0]==='/salesUnit/list' && args[1].page===2)
    result.data.content[0].itemDocNo=f.codes[0];return result;};
  await assert.rejects(captureClearanceSources(f));
  const g=fixture();g.tree[0].children[0].parentId='foreign';await assert.rejects(captureClearanceSources(g));
  const h=fixture();h.check=async()=>{if(h.calls.length>=2)throw Error('revoked');};
  await assert.rejects(captureClearanceSources(h),/revoked/);
});

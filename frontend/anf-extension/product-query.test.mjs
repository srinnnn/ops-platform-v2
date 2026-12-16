import {test} from 'node:test';
import assert from 'node:assert/strict';
import './extension/product-query.js';

const collect = globalThis.collectProducts;
const args = () => ({shop:'HCO0S01', conditionRoot:{rules:['sample']}, onPage() {}});
function reply(count, offset) {
  const results = Array.from({length:Math.min(100,count-offset)}, (_,i)=>({spuCode:'item-'+(offset+i)}));
  return {success:true, data:{count,results}};
}

test('8137 条分 82 批交付，取数串行，核验异步，复读首尾不重复交付',async()=>{
  const options = args();
  const signal = new AbortController().signal;
  const offsets = [], pages = [];
  let active = 0;
  const result = await collect({...options,signal,request:async(url,body,s)=>{
    assert.equal(s,signal);
    assert.equal(url,'https://unexapi.baozun.com/pd-searcher/products/search-list');
    assert.deepEqual(body,{
      needTotalElements:true, offset:body.offset, size:100, businessCode:'PC', lang:'ZH_CN', tenantCode:'ANF',
      keyWordWhiteList:['title','subTitle'], phraseQuery:true, storeCode:['HCO0S01'], salesOrgCode:[],
      conditionRoot:{rules:['sample']}, returnFields:['spuCode']
    });
    assert.equal(pages.length,Math.min(offsets.length,82));
    assert.equal(++active,1);
    offsets.push(body.offset);
    await Promise.resolve();
    active--;
    return reply(8137,body.offset);
  },onPage:page=>{
    options.conditionRoot.rules[0]='changed';
    pages.push(page);
    return new Promise(()=>{});
  }});
  assert.deepEqual(offsets,[...Array.from({length:82},(_,i)=>i*100),0,8100]);
  assert.equal(pages.length,82);
  assert.equal(pages.at(-1).number,82);
  assert.equal(pages.at(-1).codes.length,37);
  assert.deepEqual(result,{total:8137,first_codes:pages[0].codes,last_codes:pages.at(-1).codes});
});

for (const count of [1,100,101,200]) {
  test('AF 边界条数 '+count,async()=>{
    const offsets = [];
    await collect({...args(),shop:'ANF0S01',request:async(_,body)=>{
      assert.deepEqual(body.storeCode,['ANF0S01']);
      offsets.push(body.offset);
      return reply(count,body.offset);
    }});
    assert.deepEqual(offsets,count<=100?[0,0]:[0,100,0,100]);
  });
}

test('缺失店铺或范围时不发起查询',async()=>{
  for (const invalid of [{shop:'ANF'},{conditionRoot:null},{conditionRoot:{}},{conditionRoot:[]}]) {
    await assert.rejects(collect({...args(),...invalid,request:assert.fail}),/活动店铺/);
  }
});

test('查询失败、条数变化、缺码或跨页重复时不交付异常批次',async()=>{
  for (const change of [
    r=>{r.success=false;},r=>{r.data.count=102;},r=>{r.data.results=[];},
    r=>{r.data.results[0].spuCode='';},r=>{r.data.results[0].spuCode='item-1';}
  ]) {
    let delivered=0, requests=0;
    await assert.rejects(collect({...args(),onPage:()=>delivered++,request:(_,body)=>{
      requests++;
      const r=reply(101,body.offset);
      if (body.offset===100) change(r);
      return r;
    }}),/商品/);
    assert.equal(delivered,1);
    assert.equal(requests,2);
  }
});

test('总数相同但首尾商品变动时停止',async()=>{
  for(const changed of [3,4]){
    let calls=0;
    await assert.rejects(collect({...args(),request:(_,body)=>{
      const r=reply(110,body.offset);
      if (++calls===changed) r.data.results[0].spuCode='new';
      return r;
    }}),/复核/);
    assert.equal(calls,changed);
  }
});

test('取消在途请求后不交付、不再取数',async()=>{
  const controller=new AbortController();
  let calls=0;
  await assert.rejects(collect({...args(),signal:controller.signal,onPage:assert.fail,request:()=>{
    calls++;
    controller.abort();
    return reply(101,0);
  }}),{name:'AbortError'});
  assert.equal(calls,1);
});

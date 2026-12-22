import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const script=readFileSync(new URL('./extension/pioneer-api.js',import.meta.url),'utf8');
const id='P34348';
for (const shop of ['ANF0S01','HCO0S01']) test(shop+' 派单前先核对品牌，再拦截已终止活动',async()=>{
  const window={};
  window.top=window;
  const detail={tenantCode:'ANF',baseInfo:{bizId:id,storeCode:shop,status:4},
    baseLimit:{limitStoreCode:true,storeCode:shop,stores:[{storeCode:shop}]}};
  const context={window,location:{origin:'https://pioneer.baozun.com'},fetch:async url=>{
    assert.equal(url,'https://unexapi.baozun.com/promotion-engine-operation/promotion/'+id);
    return {ok:true,status:200,json:async()=>({success:true,data:detail})};
  }};
  runInNewContext(script,context);
  const current=context.pioneerAPI(shop);
  const other=context.pioneerAPI(shop==='ANF0S01'?'HCO0S01':'ANF0S01');
  assert.equal(await current.preflight(id),'TERMINATED');
  assert.equal(await other.preflight(id),'BRAND_MISMATCH');
  detail.baseLimit.limitStoreCode=false;
  assert.equal(await current.preflight(id),'UNVERIFIED');
  detail.baseLimit.limitStoreCode=true;
  for (const status of [null,undefined,'4',-1,3,99]) {
    detail.baseInfo.status=status;
    assert.equal(await current.preflight(id),'UNVERIFIED');
  }
  detail.baseInfo.status=2;
  assert.equal(await current.preflight(id),'MATCH');
});

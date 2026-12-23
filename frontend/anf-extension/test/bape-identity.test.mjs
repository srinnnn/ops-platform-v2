import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {inspectBapeIdentity} from '../extension/bape-identity.mjs';
import {bapeSite,openBape} from '../extension/bape-page.mjs';

const origin='https://weisas-admin.baozun.com';
const tab={id:1,active:false,status:'complete',url:origin+'/newframe/#/dashboard'};
const profile='user/fetchUserInfo', shop='ShopInformation/queryShopDetails';

// Run the actual injected function against synthetic merchant effects, including
// the profile effect's initial select. The fixture exposes no export service.
function fixture(tabs=[{...tab}]) {
  const calls=[],effects=[],queries=[],grants=[];
  const browser={
    permissions:{contains:async grant=>{grants.push(grant);return browser.allowed;}},
    allowed:true,
    tabs:{query:async query=>{queries.push(query);return tabs;}},
    scripting:{executeScript:async({target,world,func,args})=>{
      calls.push({target,world,args});
      const page=tabs.find(t=>t.id===target.tabId);
      const model=(name,data)=>({namespace:name.split('/')[0],effects:{
        [name]:function*({payload},{select,call}){
          if(name===profile)yield select();
          yield call(async()=>{
            effects.push(name);
            return {statusCode:page.signedOut?110101:100010,data};
          },name===profile?{appId:1}:payload);
        }
      }});
      const g_app={_models:[model(shop,{id:page.store??22,name:page.name??'Bape商城'}),
        model(profile,{id:page.operator??10})]};
      const location=new URL(page.url);
      const result=await runInNewContext('('+func.toString()+')(...args)',{location,g_app,args});
      return [{frameId:0,documentId:'doc-'+page.id,result}];
    }}
  };
  return {browser,calls,effects,queries,grants};
}

test('后台工作台、商品库和价格页均只读店铺与账号，核对结果不带身份数据',async()=>{
  for(const route of ['dashboard','commodity/commoditylibrary','commodity/price?view=all']){
    const f=fixture([{...tab,url:origin+'/newframe/#/'+route}]);
    assert.equal(await inspectBapeIdentity(f.browser),'verified');
    assert.deepEqual(f.queries,[{url:origin+'/newframe/*'}]);
    assert.ok(f.grants.every(v=>v===bapeSite));
    assert.deepEqual(f.calls,[{target:{tabId:1,frameIds:[0]},world:'MAIN',args:['identity',null,null]}]);
    assert.deepEqual(f.effects,[shop,profile]);
  }
});

test('未授权不探测，核对期间失去权限不报成功，授权恢复重新核对',async()=>{
  const f=fixture();
  f.browser.allowed=false;
  assert.equal(await inspectBapeIdentity(f.browser),'permission');
  assert.equal(f.queries.length,0);
  f.browser.allowed=true;
  const execute=f.browser.scripting.executeScript;
  f.browser.scripting.executeScript=async args=>{
    const frames=await execute(args);
    f.browser.allowed=false;
    return frames;
  };
  assert.equal(await inspectBapeIdentity(f.browser),'permission');
  f.browser.scripting.executeScript=execute;
  f.browser.allowed=true;
  assert.equal(await inspectBapeIdentity(f.browser),'verified');
});

test('不唤醒已丢弃的标签，不检查加载中、跳转中或无关页面',async()=>{
  const f=fixture([{...tab,discarded:true},{...tab,status:'loading'},{...tab,pendingUrl:origin},
    {...tab,url:origin+'/newframe/#/admin'},{...tab,url:'https://example.com/newframe/#/dashboard'}]);
  assert.equal(await inspectBapeIdentity(f.browser),'missing');
  assert.deepEqual(f.calls,[]);
});

test('错店和登录失效保留原执行的等待语义，登录恢复后不复用旧结果',async()=>{
  const page={...tab},f=fixture([page]);
  for(const [detail,state] of [[{store:23},'wrongShop'],[{name:'其他商城'},'wrongShop'],[{signedOut:true},'login']]){
    Object.assign(page,detail);
    assert.equal(await inspectBapeIdentity(f.browser),state);
    await assert.rejects(openBape(f.browser,new AbortController().signal),/BAPE_LOGIN/);
    for(const k in detail)delete page[k];
    assert.equal(await inspectBapeIdentity(f.browser),'verified');
  }
  await assert.rejects(openBape(f.browser,new AbortController().signal,'99'),/BAPE_LOGIN/);
  assert.ok(f.calls.every(c=>c.args[0]==='identity'));
});

test('同人多标签可用，多个不同账号或无法核实的回执禁止报告就绪',async()=>{
  const second={...tab,id:2};
  const f=fixture([tab,second]);
  assert.equal(await inspectBapeIdentity(f.browser),'verified');
  second.operator=11;
  assert.equal(await inspectBapeIdentity(f.browser),'ambiguous');
  await assert.rejects(openBape(f.browser,new AbortController().signal),/BAPE_IDENTITY/);
  second.operator=0;
  assert.equal(await inspectBapeIdentity(f.browser),'unknown');
  for(const frame of [{frameId:1,documentId:'child',result:{operator:'10'}},
    {frameId:0,result:{operator:'10'}},{frameId:0,documentId:'other',result:{operator:['10']}}]){
    f.browser.scripting.executeScript=async()=>[frame];
    assert.equal(await inspectBapeIdentity(f.browser),'unknown');
  }
  f.browser.scripting.executeScript=async()=>{throw Error('closed');};
  assert.equal(await inspectBapeIdentity(f.browser),'unknown');
});

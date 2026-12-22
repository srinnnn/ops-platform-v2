import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const script=name=>readFileSync(new URL('./extension/'+name+'.js',import.meta.url),'utf8');
const origin='https://rscsiyu-sit.baozun.com', pioneer='https://pioneer.baozun.com';
const request={type:'OPS_ANF_PREFLIGHT_V2',requestId:'b'.repeat(32),employeeId:'example',brand:'HCO',activityId:'P34348'};
const brands={ANF:'e4df136a99874a164cf5910e8f8921c9',HCO:'ac21743329a6a4f80f7be4438c19c5ef'};
const sender={id:'ext',origin,url:origin+'/workspace',frameId:0,tab:{id:1}};
const runtime=()=>({id:'ext',getManifest:()=>({version:'0.2.4'}),onMessage:{addListener(fn){this.fn=fn;}},onConnect:{addListener(){}}});
function send(to,message,from) {
  return new Promise((resolve,reject)=>{
    if (!to.onMessage.fn(structuredClone(message),from,data=>resolve(structuredClone(data)))) reject(Error('No listener'));
  });
}

// Synthetic page, extension and tab transport. Run the four production scripts together.
function setup({brand='HCO',shop=brand+'0S01',status=200,pages=[{id:2}],edit=()=>{},change=reply=>reply}={}) {
  const worker=runtime(),desk=runtime(),source=runtime();
  const me={employee_id:'example',status:'ACTIVE'};
  const entry={brand_id:brands[brand],application_id:'p4-anf-hco-review',module_id:'P4',reason:'AVAILABLE',entry:'ANF_HCO_REVIEW'};
  const detail={tenantCode:'ANF',baseInfo:{bizId:'P34348',storeCode:shop,status:2},
    baseLimit:{limitStoreCode:true,storeCode:shop,stores:[{storeCode:shop}]},privateField:'discard'};
  edit({me,entry,detail});
  const posts=[],messages=[],checks=[],reads=[],handlers={};
  const window={addEventListener:(key,fn)=>{handlers[key]=fn;},postMessage:(data,target)=>posts.push({data:structuredClone(data),target})};
  window.top=window;
  desk.sendMessage=message=>{
    messages.push(structuredClone(message));
    return send(worker,message,sender);
  };
  runInNewContext(script('desk'),{chrome:{runtime:desk},window,location:{origin},AbortSignal,
    setInterval:()=>1,clearInterval:()=>{},fetch:async(url,options)=>{
      checks.push({url,...options});
      return {status:200,json:async()=>url.endsWith('/me')?me:entry};
    }});
  const tabs={onRemoved:{addListener(){}},query:async({url})=>url===pioneer+'/*'?pages:[],
    async sendMessage(id,message,options) {
      messages.push({id,...structuredClone(message),frameId:options.frameId});
      return change(await send(source,message,{id:'ext'}),handlers);
    }};
  runInNewContext(script('background').replace('export const activityGate','const activityGate'),{chrome:{runtime:worker,tabs}});
  const tab={};
  tab.top=tab;
  runInNewContext(script('pioneer-api')+'\n'+script('source'),{
    chrome:{runtime:source},location:{origin:pioneer},window:tab,AbortSignal,fetch:async(url,options)=>{
      reads.push({url,...options});
      return {status,ok:status===200,json:async()=>({success:true,data:detail})};
    }});
  return {posts,messages,checks,reads,worker,source,deliver:async(overrides,event)=>{
    await handlers.message({source:window,origin,data:{...request,brand,...overrides},...event});
    return posts.at(-1)?.data;
  }};
}

for (const brand of ['HCO','ANF']) test(brand+' 仅查询本人的授权品牌与单条活动，确认同店或精确指出跨品牌',async()=>{
  for (const actualBrand of ['ANF','HCO']) {
    const x=setup({brand,shop:actualBrand+'0S01'});
    const {requestId,activityId}=request;
    await x.deliver({privateField:'discard'});
    assert.deepEqual(x.checks.map(({url,signal,...options})=>({url,...options})),
      ['','/workbench-task-entry?brand_id='+brands[brand]+'&application_id=p4-anf-hco-review'].map(suffix=>({
        url:origin+'/api/core/v1/me'+suffix,method:'GET',mode:'same-origin',credentials:'same-origin',redirect:'error',cache:'no-store'
      })));
    const check={kind:'preflight',requestId,brand,activityId};
    assert.deepEqual(x.messages,[{kind:'desk-online'},check,{id:2,...check,frameId:0}]);
    assert.equal(x.reads.length,1);
    assert.equal(x.reads[0].url,'https://unexapi.baozun.com/promotion-engine-operation/promotion/'+activityId);
    assert.equal(x.reads[0].headers.storecode,brand+'0S01');
    assert.equal(x.reads[0].body,undefined);
    const ok=actualBrand===brand;
    assert.deepEqual(x.posts,[{target:origin,data:{type:'OPS_ANF_PREFLIGHT_RESULT_V2',requestId,brand,activityId,
      ok,code:ok?'MATCH':'BRAND_MISMATCH',...(ok?{version:'0.2.4'}:{actualBrand})}}]);
  }
});

test('未获授权、员工不符或工作台入口不符均不访问 Pioneer',async()=>{
  for (const edit of [({me})=>me.status='DISABLED',({me})=>me.employee_id='other',
    ...Object.keys({brand_id:1,module_id:1,application_id:1,reason:1,entry:1}).map(key=>({entry})=>entry[key]='other')]) {
    const x=setup({edit});
    assert.equal((await x.deliver()).code,'DESK_REQUIRED');
    assert.equal(x.reads.length,0);
    assert.deepEqual(x.messages,[{kind:'desk-online'}]);
  }
});

test('无效窗口、编号、来源或中台身份不触发预检',async()=>{
  const x=setup();
  for (const event of [{origin:origin+'.invalid'},{source:{}}]) await x.deliver({},event);
  for (const change of [{requestId:'1'},{brand:'AF'},{activityId:'P1/'},{employeeId:''}]) await x.deliver(change);
  const check={...request,kind:'preflight'};
  for (const override of [{frameId:1},{id:'other'},{origin:origin+'.invalid'},{url:pioneer+'/'}]) {
    await assert.rejects(send(x.worker,check,{...sender,...override}));
  }
  await assert.rejects(send(x.source,check,sender));
  assert.equal(x.posts.length+x.checks.length+x.reads.length,0);
});

test('店铺限制不全、多店、活动错位或回执串单均不推断品牌',async()=>{
  for (const edit of [d=>d.tenantCode='HCO',d=>d.baseInfo.bizId='P2',d=>d.baseInfo.storeCode='ANF0S01',
    d=>d.baseLimit.storeCode='ANF0S01',d=>d.baseLimit.limitStoreCode=false,
    d=>d.baseLimit.stores.push({storeCode:'ANF0S01'}),d=>d.baseLimit.stores[0].storeCode='ANF0S01']) {
    assert.equal((await setup({edit:({detail})=>edit(detail)}).deliver()).code,'UNVERIFIED');
  }
  for (const key of ['requestId','brand','activityId','code']) {
    assert.equal((await setup({change:reply=>({...reply,[key]:'other'})}).deliver()).code,'UNVERIFIED');
  }
});

test('未开工作台、未登录、无权限或中途退出均阻止通过',async()=>{
  assert.equal((await setup({pages:[{discarded:true},{status:'loading'}]}).deliver()).code,'PIONEER_REQUIRED');
  assert.equal((await setup({status:401}).deliver()).code,'LOGIN_REQUIRED');
  assert.equal((await setup({status:403}).deliver()).code,'UNVERIFIED');
  const x=setup({change:async(reply,handlers)=>{await handlers['portal-auth-expired']();return reply;}});
  assert.equal((await x.deliver()).code,'DESK_REQUIRED');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {couponStep} from '../extension/coupon-task.mjs';
import {ritualsScope,ritualsSites} from '../extension/rituals-task.mjs';

const hash=(s,format='hex')=>createHash('sha256').update(s).digest(format);
const canonical=x=>Array.isArray(x)?x.map(canonical):x&&typeof x==='object'?
  Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
const digest=x=>hash(JSON.stringify(canonical(x)));
function scenario(options={}){
  const binding={employee_id:'staff',device_bearer:'opsr.'+'a'.repeat(32)+'.'+'b'.repeat(43),resource_id:'desk',resource_generation:3};
  const owner={binding_id:'a'.repeat(32),binding_generation:3,employee_id:'staff'};
  const task={...ritualsScope,task_id:'f'.repeat(32)},execution={...task,execution_id:'execution'};
  const resource={resource_id:'autostart-'+'e'.repeat(32),resource_generation:1};
  const lease={...resource,lease_id:'lease',fencing_token:5};
  const bound={...execution,...owner,...lease,chrome_rituals_price:true};
  const source={...bound,tool:'rituals',operation:'price',shop_id:'sit-rituals-review',
    standard_sha256:'c'.repeat(64),confirmation_sha256:'d'.repeat(64),
    channel_shops:{mini_program:'9901',wechat_shop:'wx'+'9'.repeat(16)},codes:['000001'],stop_proof_required:true,wechat_search:'batch-v2'};
  const events=[],calls=[],plans=[],posts=[];
  let clock=Date.now(),saved,approved=false,confirmed=false,complete=false;
  const file={file_id:'report',size:255,sha256:'7'.repeat(64)};
  const resultHash='4'.repeat(64);
  const base={task_id:task.task_id,standard_sha256:source.standard_sha256};
  const browser={tabs:{query:async()=>[{id:17},{id:18}]},scripting:{
    executeScript:async({target})=>[{documentId:target.tabId===18?options.mallPage:options.documentId}]},permissions:{contains:async value=>{assert.deepEqual(value,ritualsSites);return !options.revoked;}}};
  const request=async(path,body,token,signal,headers)=>{
    calls.push(path.split('/').at(-1));
    if(path.endsWith('/review-starts')){
      if(body.chrome_rituals_status){
        if(!complete)throw Object.assign(Error('pending'),{status:409});
        return {...execution,chrome_rituals_price:true,binding_id:owner.binding_id,resource_generation:3,
          closure_state:'RECEIVED',lease_current:false,status:'EXECUTION_COMPLETED',error_code:null};
      }
      assert.deepEqual(Object.keys(body).sort(),['chrome_rituals_price','code_challenge']);
      return {...execution,chrome_rituals_price:true,available:true,...options.offer};
    }
    if(path.endsWith('/redeem'))return {...task,...resource,device_bearer:'p4s.'+hash('ops-core/p4-review/session\0'+body.code_verifier,'base64url'),expires_at:new Date(clock+600000).toISOString()};
    if(path.endsWith(resource.resource_id))return {...resource,revision:11,runtime_version:'1.0.0'};
    if(path.endsWith('/heartbeats'))return {...resource,revision:12};
    if(path.endsWith('/claims'))return {assignment:{...execution,lease_id:'lease',fencing_token:5,message_type:'EXECUTION_ASSIGNMENT',source_application:'ops-p4-review'}};
    if(path.endsWith('/lease-checks'))return {...bound,execution_target:'EMPLOYEE_AGENT',execution_revision:13,...options.lease};
    if(path.endsWith('/lease-renewals'))return {...lease,execution_id:'execution',revision:14,lease_expires_at:new Date(clock+60000).toISOString()};
    if(path.endsWith('/events')){
      assert.equal(body.event_revision,events.length+1);
      events.push(body.status);
      if(body.status==='EXECUTION_COMPLETED'){
        assert.ok(confirmed);complete=true;
        if(options.lostFinal)throw Error('lost');
      }
      return {event_id:body.event_id,dispatch_state:body.status,business_validation_required:false,execution_revision:14,
        receipt_id:'receipt',lease_current:!complete,closure_state:complete?'RECEIVED':null};
    }
    if(path.endsWith('/input')){
      assert.equal(headers['X-P4-Rituals-Search'],'batch-v2');
      if(options.late&&posts.length)throw Object.assign(Error('late'),{ritualsRecovery:'REVIEW_ALREADY_STARTED'});
      return {...source,...options.input};
    }
    if(path.endsWith('/device-plan')){
      assert.equal(body.format,'rituals-source-index-v1');
      plans.push(digest(body));
      return {...base,format:'rituals-source-fields-v1',plan_sha256:plans.at(-1),fields:{}};
    }
    if(path.endsWith('/device-captures')){
      posts.push(digest(body.captures));
      if(options.disconnect&&posts.length===1)throw Error('offline');
      return {...base,capture_sha256:posts.at(-1),result_sha256:resultHash,complete:true};
    }
    if(path.endsWith('/collector-result')){
      assert.equal(headers['X-P4-Rituals-Plan'],plans.at(-1));
      if(options.unknown)throw Error('unknown');
      if(options.notReceived){
        options.notReceived=false;
        throw Object.assign(Error('empty'),{ritualsRecovery:'RITUALS_CAPTURE_NOT_RECEIVED'});
      }
      approved=true;
      const capture_sha256=posts.at(-1);
      return {...source,capture_sha256,state:'COMPLETED',result:{outcome:'FAIL',complete:true},
        review_result:{...base,producer:'FUNCTIONS',capture_sha256,result_sha256:resultHash,outcome:'FAIL',complete:true},
        local_run_id:digest([base.task_id,resultHash,file.file_id,file.sha256,file.size]).slice(0,32),
        file_archive:{state:'VERIFIED',output:{state:'VERIFIED',files:[file]}},...options.result};
    }
    if(path.endsWith('/stop-credential')){
      assert.ok(approved);const key=Buffer.alloc(32,8);
      return {scope:{...execution,...lease,store_id:source.shop_id,input_sha256:source.standard_sha256},key_id:'task-v1-'+hash(key),key:key.toString('base64url')};
    }
    if(path.endsWith('/stop-proof')){
      confirmed=true;
      return {...execution,proof_sha256:digest(body),state:'RECORDED'};
    }
    throw Error(path);
  };
  async function readRituals(){
    assert.ok(!options.revoked);
    if(options.interrupt)options.controller.abort();
    if(options.limited)throw Object.assign(Error(),{code:'LIMIT',channel:'wechat_shop',tabId:17,
      documentId:options.documentId,retryAt:Date.now()+120000});
    if(options.forbidden)throw Object.assign(Error(),{code:options.issue??'ACCESS',channel:'wechat_shop',tabId:17,documentId:options.documentId,
      stage:options.stage,issue:options.kind,retryAt:options.retryAt,raw:'DO_NOT_STORE',
      otherPage:options.mallPage?{code:'ACCESS',channel:'mini_program',tabId:18,documentId:options.mallPage}:null});
    if(options.login)throw Object.assign(Error(),{code:'LOGIN'});
    const captures=[{channel:'mini_program',n:plans.length},{channel:'wechat_shop',n:plans.length}];
    return {index:{...base,format:'rituals-source-index-v1',captures},select:async()=>({...base,captures}),dispose(){},
      async confirmProduct(){
        if(options.reloadAt===saved.phase)throw Object.assign(Error('SHOP'),{
          code:'SHOP',channel:'wechat_shop',tabId:17,documentId:options.documentId});
      }};
  }
  const step=()=>couponStep({browser,request,job:saved,binding,persist:async v=>{saved=structuredClone(v);},
    signal:(options.controller??new AbortController()).signal,now:()=>clock,onlyBrand:'rituals',bearer:'desk',readRituals});
  return {step,events,calls,plans,posts,tick:()=>{clock+=30000;},expire:()=>{clock+=700000;},saved:()=>saved};
}

for(const reloadAt of ['catalog','upload'])test('原商品页在发送前变化时暂停并保留原单 '+reloadAt,async()=>{
  const options={documentId:'original',reloadAt},s=scenario(options);
  await s.step();
  assert.equal(s.saved().phase,'login');
  assert.equal(s.saved().deniedPage.reason,'SHOP');
  assert.equal(s.plans.length,reloadAt==='catalog'?0:1);
  assert.equal(s.posts.length,0);
  await s.step();
  assert.equal(s.calls.filter(c=>c==='input').length,1);
  options.documentId='reopened';options.reloadAt=null;
  assert.equal(await s.step(),'completed');assert.equal(s.posts.length,1);
});
for(const kind of ['FORBIDDEN','SERVICE','AUTH','NETWORK','BUSINESS','FORMAT','TIMEOUT','HTTP'])test('仅在原任务保留查询步骤和受限类别 '+kind,async()=>{
  const options={documentId:'original',forbidden:true,stage:'details',kind,issue:kind==='AUTH'?'LOGIN':'ACCESS',retryAt:Date.now()+60000};
  const s=scenario(options);
  await s.step();
  assert.deepEqual(s.saved().deniedPage,{stage:'details',issue:kind,channel:'wechat_shop',reason:options.issue,tabId:17,
    documentId:'original',retryAt:options.retryAt,otherPage:null});
  options.documentId='other';await s.step();
  assert.equal(s.calls.filter(c=>c==='input').length,1);
  assert.deepEqual(s.events,['RUNNING','WAITING_FOR_USER']);
  assert.equal(s.posts.length,0);
});
test('未批准的错误内容和操作名称不会进入任务记录',async()=>{
  for(const stage of ['products','DO_NOT_STORE']){
    const s=scenario({documentId:'original',forbidden:true,stage,kind:'DO_NOT_STORE'});
    await s.step();
    assert.doesNotMatch(JSON.stringify(s.saved()),/DO_NOT_STORE/);
    assert.equal(s.saved().deniedPage.issue,undefined);
  }
});
for(const limited of [false,true])test('用户暂停与平台拒绝同时到达，恢复后保留等待时间且不再次读取 '+limited,async()=>{
  const o={documentId:'original',limited,forbidden:!limited,stage:'products',kind:'FORBIDDEN',
    controller:new AbortController(),interrupt:true,retryAt:Date.now()+60000};
  const s=scenario(o);
  await assert.rejects(s.step(),e=>e.name==='AbortError');
  assert.equal(s.saved().phase,'waiting');
  assert.equal(s.saved().deniedPage.reason,limited?'LIMIT':'ACCESS');
  assert.ok(s.saved().deniedPage.retryAt>Date.now());
  assert.deepEqual(s.events,['RUNNING']);
  o.documentId='other';o.interrupt=false;o.controller=new AbortController();
  await s.step();await s.step();
  assert.equal(s.saved().phase,'login');
  assert.equal(s.calls.filter(c=>c==='input').length,1);
  assert.deepEqual(s.events,['RUNNING','WAITING_FOR_USER']);
  assert.equal(s.posts.length,0);
});
test('Rituals 独立领取并按服务器核价结果签收，有价差也关闭执行',async()=>{
  const s=scenario();assert.equal(await s.step(),'completed');
  assert.deepEqual(s.events,['RUNNING','UPLOAD_PENDING','VALIDATING','EXECUTION_COMPLETED']);
  assert.equal(s.posts.length,1);assert.equal(s.saved(),null);
});
for(const issue of ['ACCESS','SHOP','LOGIN'])test('两站暂停只恢复一站时不重读商家页面 '+issue,async()=>{
  const options={forbidden:true,issue,documentId:'shop',mallPage:'mall'},s=scenario(options);
  await s.step();options.forbidden=false;
  options.documentId='shop2';await s.step();
  assert.equal(s.calls.filter(c=>c==='input').length,1);
  options.mallPage='mall2';assert.equal(await s.step(),'completed');
});
test('限流后保留中台续租，页面重开也不会提前请求',async()=>{
  const options={limited:true,documentId:'original'},s=scenario(options);
  await s.step();assert.equal(s.saved().deniedPage.reason,'LIMIT');
  options.limited=false; options.documentId='reopened';
  const at=s.calls.length;
  await s.step();
  assert.ok(s.calls.slice(at).includes('lease-renewals'));
  assert.ok(!s.calls.slice(at).includes('input'));assert.equal(s.posts.length,0);
  s.saved().deniedPage.retryAt=Date.now()-1;
  assert.equal(await s.step(),'completed');assert.equal(s.posts.length,1);
});
for(const issue of ['ACCESS','INVALID','SHOP','LOGIN'])test('微信未获完整结果后暂停，原页面不反复请求，处理后续跑 '+issue,async()=>{
  const options={forbidden:true,issue,documentId:'original'},s=scenario(options);
  await s.step();assert.equal(s.saved().phase,'login');
  assert.equal(s.saved().deniedPage.documentId,'original');
  options.forbidden=false;
  await s.step();assert.equal(s.calls.filter(c=>c==='input').length,1);
  assert.equal(s.posts.length,0);
  options.documentId='reopened';
  assert.equal(await s.step(),'completed');assert.equal(s.posts.length,1);
});
for(const mode of ['revoked','forbidden'])test('保留原单并在等待期间持续续租 '+mode,async()=>{
  const options={login:true,documentId:'original'},s=scenario(options);
  await s.step(); options.login=false;options[mode]=true;
  await s.step();
  for(let i=0;i<3;i++){
    s.tick();const at=s.calls.length;
    await s.step();
    const calls=s.calls.slice(at);
    assert.equal(calls.filter(c=>c==='lease-renewals').length,1);
    assert.ok(!calls.includes('input'));
    assert.equal(s.posts.length,0);
  }
  options[mode]=false;options.documentId='new';
  assert.equal(await s.step(),'completed');assert.equal(s.posts.length,1);
});
for(const invalid of [{offer:{chrome_bape_price:true}},{lease:{binding_generation:8}},
    {input:{wechat_search:null}},{input:{shop_id:'other'}},{result:{capture_sha256:'1'.repeat(64)}},{result:{local_run_id:'0'.repeat(32)}}]){
  test('Rituals 拒绝错误绑定或归档 '+JSON.stringify(invalid),async()=>{
    const s=scenario(invalid);await assert.rejects(s.step());assert.ok(!s.calls.includes('stop-proof'));
  });
}
test('Rituals 断登与商家撤权暂停，恢复仍只领原单',async()=>{
  const o={login:true},s=scenario(o);await s.step();
  o.login=false;o.revoked=true;const reads=s.calls.filter(n=>n==='input').length;
  await s.step();assert.equal(s.calls.filter(n=>n==='input').length,reads);
  o.revoked=false;assert.equal(await s.step(),'completed');
  assert.deepEqual(s.events.slice(0,3),['RUNNING','WAITING_FOR_USER','RUNNING']);
  assert.equal(s.calls.filter(n=>n==='claims').length,1);
});
test('Rituals 结果未知或网站撤权时仍只查原回执，不重复回传',async()=>{
  const o={disconnect:true,unknown:true},s=scenario(o);
  await assert.rejects(s.step(),/offline/);o.revoked=true;
  await assert.rejects(s.step(),/unknown/);o.unknown=false;
  assert.equal(await s.step(),'completed');assert.equal(s.posts.length,1);
});
for(const late of [false,true])test('Rituals 明确未接收后安全恢复，原包迟到='+late,async()=>{
  const o={disconnect:true,notReceived:true,late},s=scenario(o);
  await assert.rejects(s.step(),/offline/);await s.step();
  if(late)await s.step();
  assert.equal(await s.step(),'completed');assert.equal(s.posts.length,late?1:2);
  assert.equal(s.calls.filter(x=>x==='claims').length,1);
});
test('Rituals 已确认完成但本地中断，过期后按原设备查终态再释放',async()=>{
  const o={lostFinal:true},s=scenario(o);
  await assert.rejects(s.step(),/lost/);s.expire();o.revoked=true;
  assert.equal(await s.step(),'completed');assert.equal(s.saved(),null);assert.equal(s.posts.length,1);
});

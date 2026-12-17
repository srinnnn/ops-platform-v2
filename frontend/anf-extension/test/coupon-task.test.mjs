import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import {couponStep} from '../extension/coupon-task.mjs';

const digest=(bytes,encoding='hex')=>createHash('sha256').update(bytes).digest(encoding);
const sorted=x=>Array.isArray(x)?x.map(sorted):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sorted(x[k])])):x;
const canonical=x=>JSON.stringify(sorted(x));

function fixture(options={}) {
  const now=()=>Date.parse('2026-12-16T07:00:00Z');
  const binding={resource_id:'registration',resource_generation:5,employee_id:'owner',device_bearer:'opsr.'+'a'.repeat(32)+'.'+'b'.repeat(43)};
  const bearer='device-only';
  const owner={employee_id:'owner',binding_id:'a'.repeat(32),binding_generation:5};
  const task={brand_id:'842552234f8c9496f6c55ba2359ae221',application_id:'p4-rapido-review',task_id:'coupon1'};
  const execution={...task,execution_id:'ex1'};
  const resource={resource_id:'autostart-'+'1'.repeat(32),resource_generation:1};
  const lease={...resource,lease_id:'original',fencing_token:3};
  const context={...execution,employee_id:'owner',tool:'rapido',operation:'coupon',shop_id:'sit-rapido-review',
    standard_sha256:'c'.repeat(64),coupon_ids:['1','2']};
  const file={file_id:'archive1',sha256:'d'.repeat(64),size:157};
  const resultHash='e'.repeat(64);
  const packet={task_id:task.task_id,standard_sha256:context.standard_sha256,operation:'coupon',
    collection_complete:true,records:[{name:'模拟商品',value:'12.0'}]};
  const capture_sha256=digest(canonical(packet));
  const calls=[],events=[];
  let allowed=true,record=null,challenge,secret,token,received=false,reviewed=false,reads=0,uploads=0,released=false,stop=false;
  const key=Buffer.alloc(32,3);
  async function request(path,body,auth,signal,headers) {
    signal.throwIfAborted();
    calls.push(path);
    if(path.endsWith('/review-starts')){
      assert.equal(auth,bearer);
      if(challenge && options.expired){
        options.expired=false;
        options.old=challenge;
        challenge=null;
        throw Object.assign(Error('expired'),{expired:true});
      }
      if(options.old)assert.notEqual(body.code_challenge,options.old);
      if(challenge) {
        assert.equal(body.code_challenge,challenge);
        if(options.replacement)return {...execution,available:true,task_id:'other'};
        if(token)return {available:false};
      }
      challenge=body.code_challenge;
      return {...execution,available:true,...options.offer};
    }
    if(path.endsWith('/redeem')){
      assert.equal(auth,null);
      if(options.expiredGrant){
        options.old=challenge;
        challenge=null;
        options.expiredGrant=false;
        throw Object.assign(Error('expired'),{expired:true});
      }
      if(options.offline){options.offline=false;throw Error('offline');}
      secret=body.code_verifier;
      assert.equal(digest(secret,'base64url'),challenge);
      token='p4s.'+digest('ops-core/p4-review/session\0'+secret,'base64url');
      return {...resource,...task,device_bearer:token,expires_at:new Date(now()+600000).toISOString()};
    }
    assert.equal(auth,token);
    if(path.endsWith('/'+resource.resource_id))return {...resource,revision:11,runtime_version:'1.0.0'};
    if(path.endsWith('/heartbeats'))return {...resource,revision:12};
    if(path.endsWith('/claims')&&options.busy){options.busy=false;return {assignment:null};}
    if(path.endsWith('/claims'))return {assignment:{...execution,source_application:'ops-p4-review',
      message_type:'EXECUTION_ASSIGNMENT',lease_id:lease.lease_id,fencing_token:3,...options.claim}};
    if(path.endsWith('/lease-checks'))return {...execution,...lease,...owner,execution_target:'EMPLOYEE_AGENT',
      chrome_rapido_coupon:true,execution_revision:13,...options.check};
    if(path.endsWith('/lease-renewals'))return {...lease,execution_id:'ex1',revision:14,lease_expires_at:new Date(now()+60000).toISOString()};
    if(path.endsWith('/events')){
      events.push(body.status);
      if(body.status==='EXECUTION_COMPLETED'){
        assert.ok(stop && reviewed);
        released=true;
      }
      return {event_id:body.event_id,dispatch_state:body.status,execution_revision:12+events.length,
        lease_current:!released,business_validation_required:false,closure_state:released?'RECEIVED':null};
    }
    assert.equal(headers['X-P4-Execution-Id'],'ex1');
    assert.equal(headers['X-P4-Lease-Id'],'original');
    assert.equal(headers['X-P4-Resource-Id'],resource.resource_id);
    if(path.endsWith('/collector-context'))return {...context,...options.context};
    if(path.endsWith('/collector-captures')){
      uploads++;
      assert.deepEqual(body,packet);
      received=true;
      if(options.lostUpload)throw Error('lost');
      return {...context,capture_sha256};
    }
    if(path.endsWith('/collector-result')){
      assert.ok(received);
      return {...context,...owner,capture_sha256,coupon_review_pending:false,coupon_review_revision:reviewed?1:0,
        coupon_checks:{1:'passed',2:reviewed?'problem':'pending'},stop_ready:reviewed,
        review_result:{producer:'FUNCTIONS',result_sha256:resultHash,standard_sha256:context.standard_sha256,capture_sha256},
        file_archive:{state:'VERIFIED',output:{state:'VERIFIED',files:[file]}},
        local_run_id:digest(JSON.stringify([task.task_id,resultHash,file.file_id,file.sha256,file.size])).slice(0,32),...options.result};
    }
    if(path.endsWith('/stop-credential')){
      assert.ok(reviewed);
      assert.equal(body,secret);
      return {key:key.toString('base64url'),key_id:'task-v1-'+digest(key),scope:{...execution,...lease,
        store_id:context.shop_id,input_sha256:context.standard_sha256,...options.scope}};
    }
    if(path.endsWith('/stop-proof')){
      assert.equal(body.payload.active_operations,0);
      assert.equal(body.payload.control_channel,'CLOSED');
      assert.equal(body.signature,createHmac('sha256',key).update(canonical(body.payload)).digest('hex'));
      if(options.revising){
        options.revising=false;
        reviewed=false;
        options.result={coupon_review_pending:true};
        throw Object.assign(Error('revised'),{status:422});
      }
      if(options.lostProof&&!stop){stop=canonical(body);throw Error('lost');}
      if(stop)assert.equal(canonical(body),stop);
      stop=true;
      return {state:'RECORDED',task_id:task.task_id,execution_id:'ex1',proof_sha256:digest(canonical(body)),...options.ack};
    }
    assert.fail(path);
  }
  async function collect({checkpoint}){
    reads++;
    if(options.login && reads===1)throw Object.assign(Error('login'),{code:'RAPIDO_LOGIN',closed:!options.open});
    await checkpoint();
    return {closed:!options.open,packet};
  }
  const browser={permissions:{contains:async()=>allowed},
    tabs:{query:async()=>options.loginTabs??[]},
    scripting:{executeScript:async({target})=>[{frameId:0,documentId:'doc-'+target.tabId,result:{status:options.page}}]}};
  const step=()=>couponStep({browser,binding,bearer,now,
    signal:new AbortController().signal,job:structuredClone(record),persist:async value=>{record=structuredClone(value);},collect,request});
  return {step,calls,events,review(){reviewed=true;},revoke(){allowed=false;},
    counts:()=>({reads,uploads,released}),phase:()=>record?.phase};
}

test('人工复核含差异时，原单四步回执和停止证明都核实才释放',async()=>{
  const f=fixture();
  await f.step();
  assert.equal(f.phase(),'review');
  await f.step();
  assert.deepEqual(f.events,['RUNNING']);
  assert.ok(!f.calls.some(p=>p.includes('stop-')));
  f.review();
  assert.equal(await f.step(),'completed');
  assert.deepEqual(f.events,['RUNNING','UPLOAD_PENDING','VALIDATING','EXECUTION_COMPLETED']);
  assert.deepEqual(f.counts(),{reads:1,uploads:1,released:true});
  assert.equal(f.phase(),undefined);
});
test('上传回执丢失只读回原包，停止回执丢失原样核对',async()=>{
  const f=fixture({lostUpload:true,lostProof:true});
  await assert.rejects(f.step(),/lost/);
  assert.equal(f.phase(),'upload');
  await f.step();
  f.review();
  await assert.rejects(f.step(),/lost/);
  assert.equal(f.phase(),'proof');
  assert.equal(await f.step(),'completed');
  assert.deepEqual(f.counts(),{reads:1,uploads:1,released:true});
});
test('网站未授权时不宣布就绪，撤权后不再收尾',async()=>{
  const empty=fixture();empty.revoke();await empty.step();assert.equal(empty.calls.length,0);
  const f=fixture();await f.step();f.review();f.revoke();await assert.rejects(f.step());
  assert.equal(f.counts().released,false);
});
for(const [name,changes] of Object.entries({
  '错误品牌':{offer:{brand_id:'other'}},'其他执行':{claim:{execution_id:'changed'}},
  '错误设备':{check:{binding_generation:6}},'错误员工':{context:{employee_id:'someone'}},
  '未关闭页面':{open:true},'错单归档':{result:{local_run_id:'other'}},
  '漏审一券':{result:{coupon_checks:{1:'passed'}}},'停止凭据跨店':{scope:{store_id:'other'}},
  '停止回执错单':{ack:{execution_id:'changed'}}
}))test(name+'不释放',async()=>{
  const f=fixture(changes);
  f.review();
  await assert.rejects(f.step(),/UNCONFIRMED/);
  assert.equal(f.counts().released,false);
  if(changes.open){await f.step();assert.equal(f.counts().uploads,0);assert.equal(f.counts().reads,1);}
});

test('签名后人工重新复核，明确拒绝时核对原采集再等待',async()=>{
  const options={revising:true};
  const f=fixture(options);
  f.review();
  await f.step();
  assert.equal(f.phase(),'review');
  assert.deepEqual(f.events,['RUNNING']);
  options.result={};
  f.review();
  assert.equal(await f.step(),'completed');
  assert.deepEqual(f.counts(),{reads:1,uploads:1,released:true});
});

test('等待领取时恢复原登记的接单状态，拒绝串换任务',async()=>{
  for(const replacement of [true,false]){
    const f=fixture({busy:true,replacement});
    await f.step();
    assert.equal(f.phase(),'claim');
    if(replacement)await assert.rejects(f.step(),/UNCONFIRMED/);
    else await f.step();
    assert.equal(f.calls.filter(p=>p.endsWith('/review-starts')).length,2);
    assert.equal(f.counts().reads,replacement?0:1);
  }
});

test('兑换前中断且确认原挑战已过期，只恢复原任务',async()=>{
  const options={offline:true,expired:true};
  const f=fixture(options);
  await assert.rejects(f.step(),/offline/);
  await f.step();
  assert.equal(f.phase(),'redeem');
  options.offer={task_id:'other'};
  await assert.rejects(f.step(),/UNCONFIRMED/);
  assert.equal(f.counts().reads,0);
  options.offer={};
  await f.step();
  assert.equal(f.phase(),'review');
});

test('兑换端明确拒绝过期挑战，只允许原单重新确认',async()=>{
  const f=fixture({expiredGrant:true});
  await f.step();
  assert.equal(f.phase(),'redeem');
  assert.equal(f.counts().reads,0);
  await f.step();
  assert.equal(f.phase(),'review');
});

test('登录中断仅在采集页确已关闭且原商家恢复后继续，等待期间不重复开页',async()=>{
  const options={login:true};
  const f=fixture(options);
  await f.step();
  assert.equal(f.phase(),'login');
  await f.step();
  options.loginTabs=[{id:1,url:'https://innoadmin.innourl.cn/inno/bonus.php?from=pre',status:'complete'}];
  options.page='wrong';
  await f.step();
  assert.equal(f.counts().reads,1);
  options.page='page';
  await f.step();
  assert.equal(f.phase(),'review');
  assert.deepEqual(f.events,['RUNNING']);
  assert.equal(f.counts().uploads,1);
  f.review();
  assert.equal(await f.step(),'completed');
});
test('登录中断后若关闭结果不明或原表变更，禁止重读和释放',async()=>{
  const open=fixture({login:true,open:true});
  await assert.rejects(open.step());
  await open.step();
  assert.equal(open.phase(),'uncertain');
  const options={login:true,page:'page',loginTabs:[]};
  const f=fixture(options);
  await f.step();
  options.loginTabs.push({id:1,url:'https://innoadmin.innourl.cn/inno/bonus.php',status:'complete'});
  options.context={standard_sha256:'0'.repeat(64)};
  await assert.rejects(f.step());
  assert.deepEqual(f.counts(),{reads:1,uploads:0,released:false});
});

test('原列表仍显示过期账号时不重开采集页，新登录页可单独恢复',async()=>{
  const list={id:1,url:'https://innoadmin.innourl.cn/inno/bonus.php?from=pre',status:'complete'};
  const options={login:true,page:'page',loginTabs:[list]};
  const f=fixture(options);
  await f.step();
  await f.step();
  await f.step();
  assert.equal(f.phase(),'login');
  assert.equal(f.counts().reads,1);
  options.loginTabs.push({...list,id:2});
  await f.step();
  assert.equal(f.phase(),'review');
  assert.deepEqual(f.events,['RUNNING']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import {couponStep} from '../extension/coupon-task.mjs';

const digest=(bytes,encoding='hex')=>createHash('sha256').update(bytes).digest(encoding);
const sorted=x=>Array.isArray(x)?x.map(sorted):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sorted(x[k])])):x;
const canonical=x=>JSON.stringify(sorted(x));

function fixture(options={}) {
  const now=()=>Date.parse('2026-12-16T07:00:00Z')+(options.elapsed??0);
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
    collection_complete:true,platform_identity:{coupon_ids:['1','2']},
    records:context.coupon_ids.map(id=>({url:'https://innoadmin.innourl.cn/inno/bonus.php?act=edit&type_id='+id,
      fields:{优惠券名称:'模拟券'+id,优惠券类型:'满减券'},pageSchema:[{label:'优惠券名称'},{label:'优惠券类型'}]}))};
  const capture_sha256=digest(canonical(packet));
  const calls=[],events=[],reports=[],attempts=[];
  let allowed=true,record=null,challenge,secret,token,received=false,reviewed=false,reads=0,uploads=0,released=false,stop=false;
  const key=Buffer.alloc(32,3);
  async function request(path,body,auth,signal,headers) {
    signal.throwIfAborted();
    calls.push(path);
    if(path.endsWith('/review-starts')){
      assert.equal(auth,bearer);
      if(body.chrome_rapido_coupon_status){
        assert.equal(path,'/api/core/v1/automation/resources/registration/review-starts');
        assert.deepEqual(body,{chrome_rapido_coupon_status:true,task_id:task.task_id,
          execution_id:execution.execution_id,code_challenge:challenge});
        assert.ok(released);
        if(options.statusError)throw Object.assign(Error('lookup failed'),{status:options.statusError});
        return {...execution,chrome_rapido_coupon:true,binding_id:owner.binding_id,resource_generation:5,
          closure_state:'RECEIVED',lease_current:false,status:'EXECUTION_COMPLETED',error_code:null,...options.receipt};
      }
      if(challenge && options.expired){
        options.expired=false;
        options.old=challenge;
        challenge=null;
        throw Object.assign(Error('expired'),{expired:true});
      }
      if(options.old===body.code_challenge && challenge){
        // Rechecking an older challenge is allowed only after a different
        // one was issued. An ordinary expiry emphatically proves no terminal.
        throw Object.assign(Error('UNCONFIRMED'),{expired:true,status:410});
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
      attempts.push(structuredClone(body));
      const index=body.event_revision;
      assert.equal(body.event_id,task.task_id+'-'+index);
      assert.equal(body.error_code,null);
      assert.equal(body.result_ref,['VALIDATING','EXECUTION_COMPLETED'].includes(body.status)?task.task_id:null);
      assert.equal(body.progress,body.status==='EXECUTION_COMPLETED'?100:1);
      if(reports[index-1])assert.deepEqual(body,reports[index-1]);
      else {
        assert.equal(index,reports.length+1);
        reports.push(structuredClone(body));
        events.push(body.status);
      }
      if(body.status==='EXECUTION_COMPLETED'){
        assert.ok(stop && reviewed);
        released=true;
      }
      if(options.lostEvent===index){options.lostEvent=undefined;throw Error('lost event');}
      return {event_id:body.event_id,receipt_id:options.missingReceipt===index?undefined:'receipt-'+index,
        dispatch_state:options.wrongEvent===index?'OTHER':body.status,execution_revision:12+events.length,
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
    if(options.login && reads<=(options.interruptions??1))throw Object.assign(Error('login'),{code:'RAPIDO_LOGIN',closed:!options.open});
    await checkpoint();
    const actual=structuredClone(packet);
    options.changeRead?.(actual);
    return {closed:!options.open,packet:actual};
  }
  const browser={permissions:{contains:async()=>allowed},
    tabs:{query:async()=>options.loginTabs??[]},
    scripting:{executeScript:async({target})=>[{frameId:0,documentId:'doc-'+target.tabId,result:{status:options.page}}]}};
  const step=()=>couponStep({browser,binding,bearer,now,deferRead:options.deferRead,
    signal:new AbortController().signal,job:structuredClone(record),persist:async value=>{
      record=structuredClone(value);
      if (options.revokeOnPersist && value?.phase==='upload') allowed=false;
    },collect,request});
  return {step,calls,events,reports,attempts,review(){reviewed=true;},revoke(){allowed=false;},
    counts:()=>({reads,uploads,released}),phase:()=>record?.phase};
}
test('落盘期间撤权时禁止发送采集结果，后续轮询不补传',async()=>{
  const f=fixture({revokeOnPersist:true});
  await assert.rejects(f.step());
  assert.equal(f.counts().uploads,0);
  await assert.rejects(f.step());
  assert.equal(f.counts().uploads,0);
});

test('实际回包逐券匹配冻结任务，缺券、错券、重复、来源或确认范围变化时不发上传请求',async()=>{
  for(const changeRead of [
    packet=>packet.records.pop(),
    packet=>packet.records[1]=packet.records[0],
    packet=>delete packet.records[1].fields.优惠券类型,
    packet=>packet.records[0].pageSchema.pop(),
    packet=>packet.records[0].url+='9',
    packet=>packet.records[0].url+='&type_id=1',
    packet=>packet.records[1].url=packet.records[1].url.replace('innoadmin.innourl.cn','example.invalid'),
    packet=>packet.platform_identity.coupon_ids.pop(),
    packet=>packet.platform_identity.coupon_ids.reverse()
  ]){
    const f=fixture({changeRead});
    await assert.rejects(f.step());
    assert.equal(f.counts().uploads,0);
    assert.ok(!f.calls.some(p=>p.endsWith('/collector-captures')));
  }
});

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

test('完成已入中台但回执丢失，休眠到授权过期后只查本人原单，确认结案才解除占用',async()=>{
  const options={lostEvent:4};
  const f=fixture(options);
  f.review();
  await assert.rejects(f.step(),/lost event/);
  assert.equal(f.phase(),'finish');
  const count=f.calls.length;
  f.revoke();
  options.elapsed=600001;
  for(const status of [403,409,500]){
    options.statusError=status;
    await assert.rejects(f.step(),/lookup failed/);
    assert.equal(f.phase(),'finish');
  }
  options.statusError=null;
  for(const receipt of [
    {brand_id:'other'},{application_id:'p4-bape-price-verification'},{task_id:'other'},{execution_id:'other'},
    {binding_id:'other'},{resource_generation:6},{chrome_rapido_coupon:false},{chrome_bape_price:true},
    {available:true},{closure_state:'PENDING'},{lease_current:true},{status:'VALIDATING'},{error_code:undefined},
    {status:'FAILED',error_code:'BAPE_NO_EXPORT'},{status:'FAILED',error_code:'BAPE_EXPORT_REJECTED'}
  ]){
    options.receipt=receipt;
    await assert.rejects(f.step(),/UNCONFIRMED/);
    assert.equal(f.phase(),'finish');
  }
  options.receipt={};
  assert.equal(await f.step(),'completed');
  assert.equal(f.phase(),undefined);
  assert.ok(f.calls.slice(count).every(path=>path.endsWith('/review-starts')));
  assert.deepEqual(f.attempts.map(body=>body.event_revision),[1,2,3,4]);
  assert.deepEqual(f.counts(),{reads:1,uploads:1,released:true});
});

test('授权过期前未到最后一步，不能查询完成或重报事件',async()=>{
  for(const lostEvent of [2,3]){
    const options={lostEvent};
    const f=fixture(options);
    f.review();
    await assert.rejects(f.step(),/lost event/);
    const count=f.calls.length;
    options.elapsed=600000;
    await assert.rejects(f.step(),/UNCONFIRMED/);
    assert.equal(f.phase(),'finish');
    assert.equal(f.calls.length,count);
    assert.equal(f.counts().released,false);
  }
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
  assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER']);
  await f.step();
  assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER']);
  options.loginTabs=[{id:1,url:'https://innoadmin.innourl.cn/inno/bonus.php?from=pre',status:'complete'}];
  options.page='wrong';
  await f.step();
  assert.equal(f.counts().reads,1);
  options.page='page';
  await f.step();
  assert.equal(f.phase(),'review');
  assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER','RUNNING']);
  assert.equal(f.counts().uploads,1);
  f.review();
  assert.equal(await f.step(),'completed');
  assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER','RUNNING','UPLOAD_PENDING','VALIDATING','EXECUTION_COMPLETED']);
  assert.deepEqual(f.reports.map(b=>b.event_revision),[1,2,3,4,5,6]);
});
test('登录中断后若关闭结果不明或原表变更，禁止重读和释放',async()=>{
  const open=fixture({login:true,open:true});
  await assert.rejects(open.step());
  await open.step();
  assert.equal(open.phase(),'uncertain');
  assert.deepEqual(open.events,['RUNNING']);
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
  assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER','RUNNING']);
});

function terminalFixture(t){
  const binding={resource_id:'registration',resource_generation:5,employee_id:'owner',
    device_bearer:'opsr.'+'a'.repeat(32)+'.'+'b'.repeat(43)};
  const owner={employee_id:'owner',binding_id:'a'.repeat(32),binding_generation:5};
  const scope={brand_id:'842552234f8c9496f6c55ba2359ae221',application_id:'p4-rapido-review'};
  const offer={...scope,available:true,task_id:'original',execution_id:'run'};
  const expired={error:{code:'REVIEW_SESSION_APPROVAL_EXPIRED',outcome:'NOT_APPLIED'}};
  const terminal={...offer,...expired,binding_id:owner.binding_id,resource_generation:5,
    available:false,unclaimed:true};
  const initial={...owner,phase:'redeem',task_id:offer.task_id,execution_id:offer.execution_id,verifier:'v'.repeat(43)};
  const replies=[],polls=[];
  let record=initial;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'https://rscsiyu-sit.baozun.com/api/core/v1/automation/resources/registration/review-starts');
    assert.equal(options.credentials,'omit');
    assert.equal(options.headers.Authorization,'Bearer synthetic');
    const body=JSON.parse(options.body);
    assert.deepEqual(Object.keys(body).sort(),['chrome_rapido_coupon','code_challenge']);
    assert.equal(body.chrome_rapido_coupon,true);
    polls.push(body.code_challenge);
    const [status,result]=replies.shift();
    return {url,status,ok:status===200,text:async()=>JSON.stringify(result),json:async()=>result};
  });
  const step=(checkOnly=false)=>couponStep({browser:{permissions:{contains:async()=>true}},
    binding,bearer:'synthetic',job:structuredClone(record),checkOnly,
    now:()=>Date.parse('2026-12-17T10:00:00Z'),signal:new AbortController().signal,
    persist:async item=>{record=structuredClone(item);}});
  return {initial,offer,expired,terminal,step,polls,replies,set:item=>{record=item;},record:()=>record};
}

test('休眠超过原单截止时间，中台明确证明本设备从未领取后才可接下一单',async t=>{
  const f=terminalFixture(t);
  f.replies.push([410,f.terminal],[200,{...f.offer,task_id:'next',execution_id:'next-run'}]);
  assert.equal(await f.step(),'unclaimed');
  assert.equal(f.record(),null);
  assert.equal(f.polls.length,1);
  assert.equal(f.polls[0],digest(f.initial.verifier,'base64url'));
  await f.step(true);
  assert.equal(f.record().task_id,'next');
  assert.notEqual(f.polls[0],f.polls[1]);
});

test('终态必须同品牌、任务、设备及代数，不能凭冲突或缺失字段清除原单',async t=>{
  const f=terminalFixture(t);
  for(const change of [{task_id:'other'},{execution_id:'other'},{binding_id:'f'.repeat(32)},
      {resource_generation:1},{brand_id:'other'},{application_id:'other'},{available:true},{unclaimed:false},
      {error:{code:'REVIEW_SESSION_APPROVAL_EXPIRED',outcome:'UNKNOWN'}},
      {error:{code:'NOT_FOUND',outcome:'NOT_APPLIED'}}]){
    f.replies.push([410,{...f.terminal,...change}]);
    await assert.rejects(f.step(),/UNCONFIRMED/);
    assert.deepEqual(f.record(),f.initial);
  }
  for(const status of [403,404,409,500]){
    f.replies.push([status,f.terminal]);
    await assert.rejects(f.step(),/UNCONFIRMED/);
    assert.deepEqual(f.record(),f.initial);
  }
});

test('已兑换、已发出领取或已有租约的原单即使收到未领取回执也不能丢弃',async t=>{
  const f=terminalFixture(t);
  for(const change of [{phase:'claim'},{phase:'claim',claim:{idempotency_key:'old-key'}},
      {resource_id:'autostart-'+'1'.repeat(32)},{assignment:{lease_id:'bound'}},{claim:{idempotency_key:'old-key'}}]){
    const job={...f.initial,...change};
    f.set(job);
    f.replies.push([410,f.terminal]);
    await assert.rejects(f.step(),/UNCONFIRMED/);
    assert.deepEqual(f.record(),job);
  }
});

test('普通 410 只更新挑战，原挑战明确未领取前不能接新单或丢失新的接单依据',async t=>{
  const f=terminalFixture(t);
  const next={...f.offer,task_id:'next',execution_id:'next-run'};
  f.replies.push([410,f.expired],[200,next],[410,f.expired],[200,next],[410,f.terminal],[200,next]);
  await f.step();
  assert.equal(f.record().task_id,'original');
  const renewed=f.record();
  assert.equal(renewed.previousVerifier,f.initial.verifier);
  await assert.rejects(f.step(),/UNCONFIRMED/);
  assert.deepEqual(f.record(),renewed);
  assert.equal(await f.step(),'unclaimed');
  assert.equal(f.record().phase,'poll');
  assert.equal(f.record().task_id,undefined);
  await f.step(true);
  assert.equal(f.record().task_id,'next');
  const old=digest(f.initial.verifier,'base64url'),current=digest(renewed.verifier,'base64url');
  assert.notEqual(old,current);
  assert.deepEqual(f.polls,[old,current,old,current,old,current]);
});

test('登录恢复的同一轮查到已复核结果时，收尾接续恢复后的事件序号',async()=>{
  const options={login:true};
  const f=fixture(options);
  await f.step();
  assert.equal(f.phase(),'login');
  options.loginTabs=[{id:2,url:'https://innoadmin.innourl.cn/inno/bonus.php',status:'complete'}];
  options.page='page';
  f.review();
  assert.equal(await f.step(),'completed');
  assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER','RUNNING','UPLOAD_PENDING','VALIDATING','EXECUTION_COMPLETED']);
  assert.deepEqual(f.attempts.map(row=>row.event_revision),[1,2,3,4,5,6]);
});

test('登录等待、恢复、上传、校验和结束回执中断时，只核对同一事件且不重复采集',async()=>{
  for(const revision of [2,3,4,5,6]){
    const options={login:true,lostEvent:revision};
    const f=fixture(options);
    if(revision===2)await assert.rejects(f.step(),/lost event/);
    await f.step();
    assert.equal(f.phase(),'login');
    assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER']);
    options.loginTabs=[{id:2,url:'https://innoadmin.innourl.cn/inno/bonus.php',status:'complete'}];
    options.page='page';
    if(revision===3)await assert.rejects(f.step(),/lost event/);
    await f.step();
    assert.equal(f.phase(),'review');
    f.review();
    if(revision>3)await assert.rejects(f.step(),/lost event/);
    assert.equal(await f.step(),'completed');
    assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER','RUNNING','UPLOAD_PENDING','VALIDATING','EXECUTION_COMPLETED']);
    const duplicate=f.attempts.filter(body=>body.event_revision===revision);
    assert.equal(duplicate.length,2);
    assert.deepEqual(duplicate[0],duplicate[1]);
    assert.deepEqual(f.counts(),{reads:2,uploads:1,released:true});
  }
});

test('恢复后再次登录过期，按原执行连续上报两次真实中断，等待期间不重复提醒',async()=>{
  const options={login:true,interruptions:2,page:'page',loginTabs:[]};
  const f=fixture(options);
  await f.step();
  for(const id of [1,2]){
    assert.equal(f.phase(),'login');
    await f.step();
    await f.step();
    assert.equal(f.events.length,id*2);
    assert.equal(f.counts().reads,id);
    options.loginTabs.push({id,url:'https://innoadmin.innourl.cn/inno/bonus.php',status:'complete'});
    await f.step();
  }
  f.review();
  assert.equal(await f.step(),'completed');
  assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER','RUNNING','WAITING_FOR_USER','RUNNING',
    'UPLOAD_PENDING','VALIDATING','EXECUTION_COMPLETED']);
  assert.deepEqual(f.reports.map(b=>b.event_id),Array.from({length:8},(_,i)=>'coupon1-'+(i+1)));
  assert.deepEqual(f.counts(),{reads:3,uploads:1,released:true});
});

test('等待回执未确认、恢复时换原表或恢复回执冲突都不能继续读取商家',async()=>{
  for(const change of ['wait','standard','resume','receipt']){
    const options={login:true,wrongEvent:change==='wait'?2:change==='resume'?3:undefined,
      missingReceipt:change==='receipt'?2:undefined};
    const f=fixture(options);
    if(change==='wait'||change==='receipt')await assert.rejects(f.step(),/UNCONFIRMED/);
    else await f.step();
    options.loginTabs=[{id:3,url:'https://innoadmin.innourl.cn/inno/bonus.php',status:'complete'}];
    options.page='page';
    if(change==='standard')options.context={standard_sha256:'d'.repeat(64)};
    await assert.rejects(f.step(),/UNCONFIRMED/);
    assert.equal(f.phase(),'login');
    assert.deepEqual(f.counts(),{reads:1,uploads:0,released:false});
    assert.equal(f.events.filter(status=>status==='WAITING_FOR_USER').length,1);
  }
});

test('只在中台确认已兑换的原资源从未领取时解除过期占用，错误资源及未知领取均保留',async t=>{
  const f=terminalFixture(t);
  const id='autostart-'+'1'.repeat(32);
  const job={...f.initial,phase:'claim',resource_id:id,expires:Date.parse('2026-12-17T08:00:00Z')};
  const terminal={...f.terminal,review_resource_id:id,review_resource_generation:1};
  for(const changes of [{review_resource_id:undefined},{review_resource_generation:undefined},
      {review_resource_generation:2},{review_resource_id:'autostart-'+'2'.repeat(32)},
      {task_id:'other'},{resource_generation:1},{execution_id:'other'}]){
    f.set(job);
    f.replies.push([410,{...terminal,...changes}]);
    await assert.rejects(f.step(),/UNCONFIRMED/);
    assert.deepEqual(f.record(),job);
  }
  for(const state of [f.initial,{...job,claim:null},{...job,claim:{idempotency_key:'unknown'}},
      {...job,assignment:{lease_id:'original'}},{...job,started:'earlier'}]){
    f.set(state);
    f.replies.push([410,terminal]);
    await assert.rejects(f.step(),/UNCONFIRMED/);
    assert.deepEqual(f.record(),state);
  }
  f.set(job);
  f.replies.push([410,terminal]);
  assert.equal(await f.step(),'unclaimed');
  assert.equal(f.record(),null);
});

test('其他活动读取期间已恢复登录也只续租，释放浏览器后恢复原单',async()=>{
  const options={login:true,page:'page'};
  const f=fixture(options);
  await f.step();
  const renewals=()=>f.calls.filter(path=>path.endsWith('/lease-renewals')).length;
  const before=renewals();
  options.loginTabs=[{id:4,url:'https://innoadmin.innourl.cn/inno/bonus.php',status:'complete'}];
  options.deferRead=true;
  await f.step();
  assert.equal(renewals(),before+1);
  assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER']);
  assert.deepEqual(f.counts(),{reads:1,uploads:0,released:false});
  options.deferRead=false;
  await f.step();
  assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER','RUNNING']);
  assert.deepEqual(f.counts(),{reads:2,uploads:1,released:false});
});

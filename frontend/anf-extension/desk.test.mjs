import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
import {webcrypto} from 'node:crypto';
import manifest from './extension/manifest.json' with {type:'json'};

const source = readFileSync(new URL('./extension/desk.js',import.meta.url),'utf8');
const origin = 'https://rscsiyu-sit.baozun.com';
const job = {type:'OPS_ANF_JOB_V2', requestId:'b'.repeat(32), brand:'ANF', activityId:'P1',
  preparation_id:'draft-1', preview_sha256:'a'.repeat(64)};
const rpc = {kind:'rpc', op:'claim', brand:'HCO', body:{activity_id:'P2'}};
function create({site=origin, child=false, accept=async()=>({ok:true}), document, context, closure}={}) {
  const sent=[], posted=[], replies=[], handlers={}, intervals=new Map(), timers=new Map(), checks=[];
  let listener, counter=0;
  const window = {
    document,
    addEventListener:(type,fn)=>{handlers[type]=fn;},dispatchEvent:event=>checks.push(event.type),
    postMessage:(data,target)=>posted.push({data:structuredClone(data),target})
  };
  window.top = child ? {} : window;
  const runtime = {
    id:'extension-id', getManifest:()=>({version:manifest.version}), onMessage:{addListener:fn=>{listener=fn;}},
    sendMessage:async m=>{
      sent.push(structuredClone(m));
      if (m.kind==='start') return accept();
      if (m.kind==='bape-closure') return closure(structuredClone(m));
    }
  };
  const schedule = entries => (fn,delay)=>{
    entries.set(++counter,{fn,delay});
    return counter;
  };
  runInNewContext(source,{window, Event, location:{origin:site}, chrome:{runtime}, crypto:webcrypto,...context,
    setInterval:schedule(intervals), clearInterval:id=>intervals.delete(id),
    setTimeout:schedule(timers), clearTimeout:id=>timers.delete(id)});
  return {sent,posted,replies,handlers,intervals,timers,checks,
    deliver:(data,extra)=>handlers.message({origin,source:window,data,...extra}),
    receive:(message,extra)=>listener(message,{id:runtime.id,...extra},reply=>replies.push(structuredClone(reply)))};
}

test('仅顶层 SIT 工作台登记，单次心跳，隐藏停发，恢复重新登记',()=>{
  for(const config of [{child:true},{site:origin+'.invalid'}]) {
    const x=create(config);
    assert.equal(x.sent.length,0);
    assert.equal(x.handlers.message,undefined);
  }
  const x=create();
  x.handlers.pageshow();
  assert.deepEqual(x.sent,[{kind:'desk-online'}]);
  const [timer]=x.intervals.values();
  assert.equal(timer.delay,20000);
  timer.fn();
  x.handlers.pagehide();
  assert.equal(x.intervals.size,0);
  assert.equal(x.receive(rpc),undefined);
  x.handlers.pageshow();
  assert.equal(x.intervals.size,1);
  assert.deepEqual(x.sent,Array(3).fill({kind:'desk-online'}));
});

test('版本和任务回执绑定请求编号，只向扩展提交四个字段',async()=>{
  const x=create();
  const requestId='1'.repeat(32);
  await x.deliver({type:'OPS_ANF_PING_V1',requestId});
  await x.deliver({...job,type:'OPS_ANF_JOB_V1'});
  assert.equal(x.posted.length,0);
  await x.deliver({type:'OPS_ANF_PING_V2',requestId});
  await x.deliver({...job, extra:123});
  assert.deepEqual(x.posted,[
    {data:{type:'OPS_ANF_READY_V2',requestId, version:manifest.version},target:origin},
    {data:{type:'OPS_ANF_JOB_ACK_V2',requestId:job.requestId,ok:true},target:origin}
  ]);
  assert.deepEqual(x.sent[1],{kind:'start',binding:{brand:'ANF',activity_id:'P1',
    preparation_id:job.preparation_id,preview_sha256:job.preview_sha256}});
});

test('异源、其他窗口、无效请求和错误绑定均不向后台提交',async()=>{
  const x=create();
  await x.deliver(job,{source:{}});
  await x.deliver(job,{origin:origin+'.invalid'});
  await x.deliver({...job,requestId:'other'});
  assert.equal(x.posted.length,0);
  for(const bad of [{brand:'AF'},{activityId:'p1'},{preparation_id:[]},{preview_sha256:'bad'}]) {
    await x.deliver({...job,...bad});
    assert.equal(x.posted.at(-1).data.ok,false);
  }
  assert.equal(x.sent.length,1);
});

test('后台拒绝或连接失败时不重复提交',async()=>{
  for(const accept of [async()=>({ok:false}),async()=>{throw new Error('offline');}]) {
    const x=create({accept});
    await x.deliver(job);
    assert.equal(x.posted[0].data.ok,false);
    assert.equal(x.sent.length,2);
  }
});

test('仅在本窗口中台实际回应探测后报告可用，探测不携带任务信息',async()=>{
  const x=create();
  const ping={kind:'available'};
  x.receive(ping,{id:'other'});
  x.receive(ping,{tab:{id:3}});
  assert.equal(x.replies.length,0);
  assert.equal(x.receive(ping),true);
  assert.equal(x.replies.length,0);
  const id=x.posted[0].data.id;
  assert.match(id,/^[a-f0-9]{32}$/);
  assert.deepEqual(x.posted,[{target:origin,data:{type:'OPS_ANF_PROBE_V2',id}}]);
  const reply={type:'OPS_ANF_RPC_RESULT_V2',id,ok:true};
  await x.deliver(reply,{source:{}});
  await x.deliver(reply,{origin:'https://example.invalid'});
  await x.deliver({...reply,id:'wrong'});
  assert.equal(x.replies.length,0);
  await x.deliver(reply);
  assert.equal(x.timers.size,0);
  x.handlers.pagehide();
  x.receive(ping);
  assert.deepEqual(x.replies,[{ok:true}]);
  assert.equal(x.posted.length,1);
});

test('旧工作台未响应或已关闭均不可用，不接受迟到回执',async()=>{
  for (const closed of [false,true]) {
    const x=create();
    x.receive({kind:'available'});
    const [timer]=x.timers.values();
    assert.equal(timer.delay,1500);
    if (closed) x.handlers.pagehide();
    else timer.fn();
    assert.equal(x.timers.size,0);
    if (closed) x.handlers.pageshow();
    await x.deliver({type:'OPS_ANF_RPC_RESULT_V2',id:x.posted[0].data.id,ok:true});
    assert.deepEqual(x.replies,[{ok:false}]);
    assert.equal(x.posted.length,1);
  }
});

test('只接受扩展后台发起的指定操作',()=>{
  const x=create();
  x.receive(rpc,{id:'other'});
  x.receive(rpc,{tab:{id:4}});
  x.receive({...rpc,brand:'unknown'});
  x.receive({...rpc,op:'create'});
  x.receive({...rpc,kind:'other'});
  assert.equal(x.posted.length,0);
  for(const op of ['get','claim','progress','finish','fail']) {
    assert.equal(x.receive({...rpc,op}),true);
    const {data,target}=x.posted.at(-1);
    assert.match(data.id,/^[a-f0-9]{32}$/);
    assert.equal(target,origin);
    assert.deepEqual(data,{type:'OPS_ANF_RPC_V2',id:data.id,op,brand:rpc.brand,body:rpc.body});
  }
  assert.equal(new Set(x.posted.map(entry=>entry.data.id)).size,5);
});

test('并发回执按随机编号转交一次，过滤无关字段及跨窗口回复',async()=>{
  const x=create();
  x.receive(rpc);
  x.receive({...rpc,op:'progress'});
  const [a,b]=x.posted.map(entry=>entry.data.id);
  const reply={type:'OPS_ANF_RPC_RESULT_V2', id:b, ok:true, job:{stage:'READ'}, extra:1};
  await x.deliver(reply,{source:{}});
  await x.deliver(reply,{origin:'https://example.invalid'});
  await x.deliver({...reply,id:'unknown'});
  assert.equal(x.replies.length,0);
  await x.deliver(reply);
  await x.deliver(reply);
  await x.deliver({...reply,id:a,ok:false,status:403});
  assert.deepEqual(x.replies,[{ok:true,job:reply.job},{ok:false,status:403}]);
  assert.equal(x.timers.size,0);
});

test('超时或关闭页面后忽略迟到回执，不重放',async()=>{
  for(const hidden of [false,true]){
    const x=create();
    x.receive(rpc);
    const [timer]=x.timers.values();
    assert.equal(timer.delay,65000);
    if(hidden) x.handlers.pagehide();
    else timer.fn();
    assert.equal(x.timers.size,0);
    if(hidden) x.handlers.pageshow();
    await x.deliver({type:'OPS_ANF_RPC_RESULT_V2',id:x.posted[0].data.id,ok:true});
    assert.deepEqual(x.replies,[{ok:false}]);
    assert.equal(x.posted.length,1);
  }
});

test('只允许扩展本身请求在中台查看历史，不打开新窗口',()=>{
  const x=create();
  x.receive({kind:'history',brand:'HCO'},{tab:{id:4}});
  assert.equal(x.posted.length,0);
  x.receive({kind:'history',brand:'ANF'});
  assert.deepEqual(x.posted,[{data:{type:'OPS_ANF_HISTORY',brand:'ANF'},target:origin}]);
});

test('登录过期通知不附带身份信息，原页面的迟到回执失效',async()=>{
  const x=create();
  assert.equal(x.receive(rpc),true);
  const {id}=x.posted[0].data;
  await x.handlers['portal-auth-expired']();
  assert.deepEqual(x.sent.at(-1),{kind:'desk-expired'});
  await x.deliver({type:'OPS_ANF_RPC_RESULT_V2',id,ok:true,job:{stage:'VERIFY'}});
  assert.deepEqual(x.replies,[{ok:false,status:401}]);
  assert.equal(x.timers.size,0);
});

test('工作台已核实员工时仅转交必要编号，不透传操作、资料或登记信息',async()=>{
  const x=create(),confirm=x.handlers['portal-auth-confirmed'];
  assert.deepEqual(x.checks,['portal-auth-check']);
  for(const employee_id of [null,'',' ','a/b','a'.repeat(129),7])await confirm({detail:{employee_id}});
  assert.deepEqual(x.sent,[{kind:'desk-online'}]);
  await confirm({detail:{employee_id:'owner',action:'resume',name:'unneeded'}});
  assert.deepEqual(x.sent.at(-1),{kind:'desk-owner',employee_id:'owner'});
  x.handlers.pagehide();
  await confirm({detail:{employee_id:'other'}});
  assert.equal(x.sent.length,2);
  x.handlers.pageshow();
  assert.deepEqual(x.checks,['portal-auth-check','portal-auth-check']);
});

const brand_id='b3fcfcc319ba669fae2a92780cc62601', employee_id='test-owner';
const task_id='a'.repeat(32), execution_id='b'.repeat(32);
const challenge='c'.repeat(64), proof='d'.repeat(64);
const meURL=origin+'/api/core/v1/me';
const recoveryURL=origin+'/api/core/v1/automation/review-recovery/'+execution_id;
const checkURL=recoveryURL+'?brand_id='+brand_id;
const check={type:'OPS_BAPE_CLOSURE_CHECK_V1',task_id,execution_id};
const waiting={task_id,execution_id,brand_id,application_id:'p4-bape-price-verification',shop_id:'22',
  device_suffix:'123abc',device_status:'OFFLINE',last_heartbeat_at:null,can_unlock:false,can_cancel:false,
  revision:42,state:'OUTCOME_UNKNOWN',store_held:true,closure_received:false,recovery_mode:'NONE',
  device_confirmation:{phase:'REQUIRED',challenge}};
const terminal={...waiting,revision:43,state:'FAILED',store_held:false,closure_received:true,recovery_mode:'MANUAL',
  device_confirmation:{phase:'RECEIVED',challenge:'e'.repeat(64)}};
const deskURL=origin+'/workspace/workbench-p4?brand_id='+brand_id;
const result=state=>({target:origin,data:{type:'OPS_BAPE_CLOSURE_RESULT_V1',task_id,execution_id,state}});
const receipt=operation=>({kind:'bape-closure',employee_id,task_id,execution_id,operation,
  challenge:operation==='received'?terminal.device_confirmation.challenge:challenge});

// Exercise the isolated content script with synthetic Core and worker replies.
function closurePage() {
  const calls=[], cookies=[], location={origin,href:deskURL};
  const page={me:{employee_id,status:'ACTIVE',is_superadmin:true},row:waiting,
    csrf:'synthetic%2Dcsrf',reply:m=>m.operation==='confirm'?{ok:true,proof}:{ok:true},
    write:()=>{page.row=terminal;}};
  let capture;
  const document={addEventListener:(name,fn,useCapture)=>{if(name==='click'&&useCapture)capture=fn;}};
  const button={ownerDocument:document,isConnected:true,hasAttribute:name=>name==='data-bape-closure',
    dataset:{taskId:task_id,executionId:execution_id}};
  const context={location,AbortSignal,cookieStore:{get:async name=>{cookies.push(name);return {value:page.csrf};}},
    fetch:async(url,init)=>{
      calls.push({url,...init});
      const body=url===meURL?page.me:url===checkURL?page.row:undefined;
      if(init.method==='POST')await page.write();
      const response={url,status:200,redirected:false,json:async()=>structuredClone(body)};
      return page.intercept?await page.intercept(response,init):response;
    }};
  const x=create({document,context,closure:m=>page.reply(m)});
  const click=(isTrusted=true,enabled=true)=>capture({isTrusted,target:{
    closest:selector=>enabled&&selector==='button[data-bape-closure]:enabled'?button:null}});
  return Object.assign(page,x,{button,location,calls,cookies,click,read:()=>x.deliver(check),
    writes:()=>calls.filter(c=>c.method==='POST'),worker:()=>x.sent.filter(m=>m.kind==='bape-closure')});
}

test('仅本人点击后以原任务提交一次，页面只收到状态，读回终态后再确认原机收尾',async()=>{
  const x=closurePage();
  await x.read();
  assert.deepEqual(x.posted,[result('ready')]);
  assert.deepEqual(x.cookies,[]);
  assert.deepEqual(x.calls.map(c=>c.url),[meURL,checkURL,meURL]);
  assert.deepEqual(x.worker(),[receipt('inspect')]);
  const writing=x.click();
  assert.deepEqual(x.posted.at(-1),result('pending'));
  await x.click();
  await x.read();
  await writing;
  await x.click();
  assert.deepEqual(x.worker(),['inspect','confirm','received'].map(receipt));
  assert.equal(x.writes().length,1);
  assert.deepEqual(x.cookies,['__Host-ops-core-csrf']);
  const [request]=x.writes();
  assert.equal(request.url,recoveryURL);
  assert.deepEqual({...request.headers},{'Content-Type':'application/json','X-CSRF-Token':'synthetic-csrf'});
  assert.deepEqual(JSON.parse(request.body),{brand_id,task_id,action:'UNLOCK',expected_revision:42,
    idempotency_key:'bape-closure-'+execution_id,device_confirmation:{challenge,proof}});
  assert.deepEqual(x.calls.slice(-5).map(c=>c.url),[meURL,recoveryURL,meURL,checkURL,meURL]);
  for(const c of x.calls){
    assert.deepEqual([c.mode,c.credentials,c.redirect,c.cache,c.referrerPolicy],
      ['same-origin','same-origin','error','no-store',c.method==='POST'?'origin':'no-referrer']);
    if(c.method!=='POST'){
      assert.equal(c.method,'GET');
      assert.ok([meURL,checkURL].includes(c.url));
      assert.equal(c.body,undefined);
      assert.equal(c.headers,undefined);
    }
  }
  for(const message of x.posted)assert.deepEqual(message,result(message.data.state));
  assert.deepEqual(x.posted.at(-1),result('closed'));
});

test('异源、错页、伪造确认消息、未就绪或合成点击均不能代替本人确认',async()=>{
  const x=closurePage();
  for(const href of [origin+'/workspace',deskURL+'#other',deskURL+'&brand_id='+brand_id,deskURL.replace(brand_id,task_id)]){
    x.location.href=href;
    await x.read();
  }
  x.location.href=deskURL;
  await x.deliver(check,{source:{}});
  await x.deliver(check,{origin:origin+'.invalid'});
  for(const extra of [{task_id:'short'},{execution_id:'../other'},{operation:'confirm'},{proof},
    {type:'OPS_BAPE_CLOSURE_CONFIRM_V1'},{type:'OPS_BAPE_CLOSURE_RESULT_V1',state:'closed'}])await x.deliver({...check,...extra});
  await x.click();
  assert.deepEqual(x.calls,[]);
  assert.deepEqual(x.worker(),[]);
  await x.read();
  await x.click(false);
  await x.click(true,false);
  x.button.dataset.executionId=task_id;
  await x.click();
  assert.deepEqual(x.worker(),[receipt('inspect')]);
  assert.deepEqual(x.writes(),[]);
});

test('原单、店铺、权限及冻结阶段均须来自同源读回，不接受其他终态或缺失的证明',async()=>{
  for(const override of [{task_id:execution_id},{execution_id:task_id},{brand_id:task_id},{application_id:'other'},
    {shop_id:'23'},{shop_id:22},{revision:0},{state:'RUNNING'},{store_held:false},{closure_received:true},
    {recovery_mode:'MANUAL'},{can_unlock:true},{can_cancel:true},{device_suffix:''},{device_status:'other'},
    {device_confirmation:undefined},{device_confirmation:{phase:'REQUIRED',challenge:'X'.repeat(64)}},
    {...terminal,store_held:true},{...terminal,state:'OUTCOME_UNKNOWN'},{...terminal,closure_received:false},
    {...terminal,recovery_mode:'AUTO'},{...terminal,device_confirmation:waiting.device_confirmation}]){
    const x=closurePage();
    x.row={...waiting,...override};
    await x.read();
    await x.click();
    assert.deepEqual(x.worker(),[]);
    assert.deepEqual(x.writes(),[]);
    assert.deepEqual(x.posted,[result('unavailable')]);
  }
  for(const override of [{status:401},{status:403},{redirected:true},{url:origin+'/login'}]){
    const x=closurePage();
    x.intercept=r=>r.url===checkURL?{...r,...override}:r;
    await x.read();
    assert.deepEqual(x.worker(),[]);
    assert.deepEqual(x.posted,[result('unavailable')]);
  }
});

test('复核期间换人、过期、失权或换单，以及缺少同机证明时，均不发送收尾',async()=>{
  for(const change of [
    x=>{x.me.employee_id='different';},x=>{x.me.status='INACTIVE';},x=>{x.me.is_superadmin=false;},
    x=>{x.me.is_superadmin='true';},x=>{x.location.href=origin+'/workspace';},x=>{x.button.isConnected=false;},
    x=>{x.button.dataset.taskId=execution_id;},x=>{x.button.hasAttribute=()=>false;},x=>x.handlers.pagehide(),
    x=>x.handlers['portal-auth-expired'](),x=>x.handlers['portal-auth-confirmed']({detail:{employee_id:'different'}})
  ]){
    const x=closurePage();
    await x.read();
    x.reply=async()=>{await change(x);return {ok:true,proof};};
    await x.click();
    assert.deepEqual(x.writes(),[]);
  }
  for(const change of [x=>{x.csrf='';},x=>{x.row={...waiting,revision:43};},
    x=>{x.row={...waiting,device_confirmation:{phase:'REQUIRED',challenge:proof}};},
    x=>{x.reply=()=>({ok:false,proof});},x=>{x.reply=()=>({ok:true,proof:'invalid'});},
    x=>{x.reply=()=>{throw Error();};}]){
    const x=closurePage();
    await x.read();
    change(x);
    await x.click();
    assert.deepEqual(x.writes(),[]);
    assert.deepEqual(x.posted.at(-1),result('unavailable'));
  }
});

test('结果未知只读核实，过期回执、原机未核销或未收到终态时不能显示已释放',async()=>{
  const x=closurePage();
  x.write=()=>{throw Error('no reply');};
  await x.read();
  await x.click();
  await x.click();
  await x.read();
  assert.deepEqual(x.posted.at(-1),result('pending'));
  x.row={...terminal,revision:waiting.revision};
  await x.read();
  assert.deepEqual(x.worker(),['inspect','confirm'].map(receipt));
  x.row=terminal;
  x.reply=()=>({ok:false});
  await x.read();
  assert.deepEqual(x.posted.at(-1),result('pending'));
  x.reply=()=>({ok:true});
  await x.read();
  assert.deepEqual(x.posted.at(-1),result('closed'));
  assert.equal(x.writes().length,1);
  assert.deepEqual(x.worker(),['inspect','confirm','received','received'].map(receipt));
});

test('重入终态仅通知原机，收尾响应丢失后能从服务端读回，换人则不核销',async()=>{
  for(const mode of ['alreadyClosed','lostReply','switched']){
    const x=closurePage();
    if(mode==='alreadyClosed')x.row=terminal;
    x.write=()=>{
      x.row=terminal;
      if(mode==='switched')x.me.employee_id='other';
      throw Error('no reply');
    };
    await x.read();
    await x.click();
    assert.deepEqual(x.worker(),(mode==='alreadyClosed'?['received']:mode==='switched'?['inspect','confirm']:
      ['inspect','confirm','received']).map(receipt));
    assert.deepEqual(x.posted.at(-1),result(mode==='switched'?'pending':'closed'));
    assert.equal(x.writes().length,mode==='alreadyClosed'?0:1);
  }
});

test('用户在只读轮询中点击时，保留本人此次确认，忽略迟到的轮询结果',async()=>{
  const x=closurePage();
  await x.read();
  const polling=x.read();
  await Promise.all([polling,x.click()]);
  assert.deepEqual(x.posted.at(-1),result('closed'));
  assert.equal(x.writes().length,1);
});

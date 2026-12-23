import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
import {archiveStep,couponStep} from '../extension/coupon-task.mjs';
import {bapePage,openBape} from '../extension/bape-page.mjs';
import {bapeScope,bapeTask} from '../extension/bape-task.mjs';
import {catalogBaseline,catalogRecord} from '../extension/catalog-history.mjs';

const signal=new AbortController().signal;
const hash=text=>createHash('sha256').update(text).digest('hex');
const now=()=>Date.parse('2026-12-21T09:16:00.853Z');
const counts={selling:{count:1},warehouse:{count:0},skus:{count:1},sha256:'d'.repeat(64)};
const record={id:11,storeId:22,userId:123,eventType:102,queryContent:{type:2,storeId:22},
  createTime:'2026-12-21 17:15:58',eventStatus:3,successCount:1,failureCount:0,fileResult:true,fileName:'goods.zip'};
const history=(...list)=>({pages:[{status:200,more:false,body:{data:{list}}}]});
const intent={brand_code:'BAPE',store_id:'22',operator_id:'123',contract_version:'BAPE_STORE22_V1',
  expected_products:1,submitted_after:new Date(now()).toISOString(),baseline_ids:['10']};

test('店 22 使用已登录页面的业务方法，不读取登录凭据或点击页面',()=>{
  const page=readFileSync(new URL('../extension/bape-page.mjs',import.meta.url),'utf8');
  assert.doesNotMatch(page,/localStorage|sessionStorage|document\.cookie|Authorization|Bearer |\.click\(|querySelector|tabs\.(create|update)|XMLHttpRequest/);
});

test('商城完成无路径回执支持 2.853 秒偏移，只收本人唯一且不在原列表的记录',()=>{
  const contract={eventType:'102',windowSeconds:120};
  const original={...record,id:10};
  assert.deepEqual(catalogBaseline(history(original),'22','123',now(),5000),['10']);
  assert.equal(catalogRecord(history(record,original),intent,contract).state,'ready');
  assert.equal(catalogRecord(history(original),intent,contract),undefined);
  assert.equal(catalogRecord(history({...record,userId:8}),intent,contract),undefined);
  assert.equal(catalogRecord(history({...record,createTime:'2026-12-21 17:15:55'}),intent,contract),undefined);
  assert.equal(catalogRecord(history({...record,fileResult:false}),intent,contract).state,'pending');
  assert.throws(()=>catalogRecord(history(record,{...record,id:12}),intent,contract),/AMBIGUOUS/);
});

test('跨页传参不依赖空字段，规格请求不带商品筛选，缺失或未知类型禁止读取',async()=>{
  const calls=[];
  const model=(namespace,effect,data)=>({namespace,effects:{[namespace+'/'+effect]:function*({payload},{select,call}){
    if(namespace==='user')yield select();
    yield call(async body=>{
      if(namespace==='goods')calls.push(body);
      return {statusCode:'100010',data};
    },namespace==='user'?{appId:1}:payload);
  }}});
  const location=new URL('https://weisas-admin.baozun.com/newframe/#/dashboard');
  const models=[model('ShopInformation','queryShopDetails',{id:22,name:'Bape商城'}),
    model('user','fetchUserInfo',{id:123}),model('goods','fetchGoodsPriceList',{
      paginator:{page:1,totalPages:1,totalCount:1,hasNextPage:false},
      list:[{skuId:12,skuCode:'SKU',itemCode:'S',storeSalePrice:'10.09',skuStatus:1}]})];
  const read=runInNewContext('('+bapePage.toString()+')',{location,g_app:{_models:models}});
  assert.equal((await read('inventory','123',{status:null,first:1,last:1})).error,'unconfirmed');
  for(const status of [null,undefined,'',0,'all']){
    const arg=JSON.parse(JSON.stringify({status,first:1,last:1},(_,v)=>v===null?undefined:v));
    assert.equal((await read('inventory','123',arg)).error,'unconfirmed');
  }
  assert.deepEqual(calls,[]);
  const answer=await read('inventory','123',{status:'sku',first:1,last:1});
  assert.deepEqual(JSON.parse(JSON.stringify(answer.rows)),[['12','SKU','S',1009,true]]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)),[{page:1,pageSize:500}]);
});

test('逐页核对全部规格，第二页价格改变或等量换成重复规格不能漏过',async()=>{
  let price=5,duplicate=false;
  const pages=[];
  const browser={permissions:{contains:async()=>true},tabs:{query:async()=>[
    {id:2,status:'complete',url:'https://weisas-admin.baozun.com/newframe/#/dashboard'}]},
    scripting:{executeScript:async({args:[action,operator,arg],world})=>{
      assert.equal(world,'MAIN');
      const response=result=>[{result,frameId:0,documentId:'one'}];
      if(action==='identity')return response({operator:'123'});
      assert.equal(action,'inventory');
      if(arg.status==='1'||arg.status==='2')return response(arg.status==='2'?{total:1,pages:1,rows:[['1','C']]}:{total:0,pages:0,rows:[]});
      assert.equal(arg.status,'sku');
      const rows=[];
      for(let n=arg.first;n<=arg.last;n++){
        pages.push(n);
        for(let i=(n-1)*500;i<Math.min(n*500,1001);i++)rows.push([String(duplicate&&i===505?1:i+1),'S'+i,'C',i===505?price:5,true]);
      }
      return response({total:1001,pages:3,rows});
    }}};
  const site=await openBape(browser,signal);
  const inventory=()=>site.inventory(async()=>{});
  const before=await inventory();
  price=123;
  assert.notEqual((await inventory()).sha256,before.sha256);
  assert.deepEqual(pages,[1,2,3,1,2,3]);
  duplicate=true;
  await assert.rejects(inventory(),/DUPLICATE/);
});

test('同一商品集合等量互换上下架必须拦截，只改变返回顺序仍可继续',async()=>{
  let selling=[['10','A'],['2','B']],warehouse=[['30','C']];
  let calls=0;
  const browser={permissions:{contains:async()=>true},tabs:{query:async()=>[
    {id:2,status:'complete',url:'https://weisas-admin.baozun.com/newframe/#/dashboard'}]},
    scripting:{executeScript:async({args:[action,,arg]})=>{
      const response=result=>[{result,frameId:0,documentId:'one'}];
      if(action==='identity')return response({operator:'123'});
      assert.equal(action,'inventory');
      calls++;
      assert.ok(['1','2','sku'].includes(arg.status));
      const rows=arg.status==='2'?selling:arg.status==='1'?warehouse:[['5','A01','A',1230,true]];
      return response({total:rows.length,pages:1,rows});
    }}};
  const site=await openBape(browser,signal);
  const read=()=>site.inventory(async()=>{});
  const before=await read();
  selling.reverse();
  assert.deepEqual(await read(),before);
  [selling[0],warehouse[0]]=[warehouse[0],selling[0]];
  const after=await read();
  assert.equal(after.sha256,before.sha256);
  assert.equal(after.selling.count,before.selling.count);
  assert.equal(after.warehouse.count,before.warehouse.count);
  assert.notEqual(after.selling.ids_sha256,before.selling.ids_sha256);
  assert.equal(calls,9);
});

function scenario(){
  const owner={employee_id:'one',binding_id:'browser',binding_generation:1};
  const execution={...bapeScope,task_id:'order',execution_id:'run'};
  const scope={...execution,...owner,tool:'bape',operation:'price_review',shop_id:'22',store_name:'Bape商城',
    contract_version:'BAPE_STORE22_V1',chrome_bape_price:true,export_confirmed:true,stop_proof_required:true,
    standard_sha256:'c'.repeat(64),file_archive:{inputs:{state:'VERIFIED',files:[{sha256:'c'.repeat(64)}]}},
    bape_export_started:false,progress_revision:0};
  const f={job:{phase:'start'},submissions:0,events:[],scope,checks:0,lookups:0,historyReads:0,downloads:0};
  const checkpoint=async()=>{if(++f.checks===f.disconnect)throw Error('offline');};
  const openMerchant=async()=>{
    if(f.login)throw Error('BAPE_LOGIN');
    return {operator:'123',inventory:async()=>counts,
      history:()=>{f.historyReads++;return f.submissions?history(f.record??record):history();},
      submit:async()=>{
        if(f.expiredLogin)throw Error('BAPE_NOT_SENT');
        f.submissions++;
        if(f.confirmed)return {ok:true};
        throw Error('lost');
      },
      download:async()=>{
        f.downloads++;
        if(f.timeout)throw Error('timeout');
        // A complete ZIP directory with no workbooks instead of the required one.
        const empty=Buffer.alloc(22);
        empty.writeUInt32LE(0x06054b50);
        return empty;
      }};
  };
  const p4=async (path,body,headers)=>{
    if(path.endsWith('/input'))return scope;
    if(path.endsWith('/progress')){
      const frozen={bape_export_started:true,bape_intent_sha256:hash(JSON.stringify(body.bape_intent)),
        bape_inventory_sha256:body.bape_inventory_sha256,bape_snapshot_sha256:body.bape_snapshot_sha256};
      Object.assign(scope,frozen);
      return {status:'RUNNING',revision:body.revision,...frozen};
    }
    if(path.endsWith('/stop-credential')){
      f.signing++;
      assert.equal(headers['X-P4-No-Export'],'true');
      assert.equal(headers['X-P4-Not-Sent-Intent'],scope.bape_intent_sha256);
      if(f.inFlight)throw Object.assign(Error('service window'),{status:409});
      return {ok:true};
    }
    if(path.endsWith('/stop-proof')){
      assert.equal(headers['X-P4-Not-Sent-Intent'],scope.bape_intent_sha256);
      return {task_id:'order',execution_id:'run',proof_sha256:hash(JSON.stringify(body)),state:'RECORDED'};
    }
    if(path.endsWith('/bape-result')){
      f.lookups++;
      if(f.missing)throw Object.assign(Error('missing'),{status:409,retryCapture:true});
      throw Object.assign(Error('rejected'),{status:422});
    }
    assert.fail(path);
  };
  f.time=now();f.signing=0;
  f.tick=()=>bapeTask({signal,owner,execution,checkpoint,job:f.job,p4,event:async (s,revision)=>{
    f.events.push(s);
    if(s==='WAITING_FOR_USER'&&f.loseWait){f.lostRevision=revision;throw Error('wait receipt lost');}
    if(s==='FAILED'&&f.loseEnd)throw Error('end not confirmed');
  },openMerchant,now:()=>f.time,canonical:JSON.stringify,save:async patch=>Object.assign(f.job,patch),
    stopProof:async(key,scope,run,clock,noExport)=>{assert.equal(noExport,true);return {synthetic:true};},
    persist:async value=>{f.job=value;}});

  return f;
}

test('导出前断线可沿原意图继续，已发结果未知只能核对一次，绝不重发',async()=>{
  const f=scenario();
  f.disconnect=5;
  await assert.rejects(f.tick(),/offline/);
  assert.equal(f.submissions,0);
  assert.equal(f.job.phase,'registering');
  await assert.rejects(f.tick(),/lost/);
  await f.tick();
  await f.tick();
  assert.equal(f.submissions,1);
  assert.equal(f.job.candidate,'11');
  assert.equal(f.job.phase,'unconfirmed');
  assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER']);
});

test('最后一次身份校验明确未发出时登录恢复后只调用一次导出',async()=>{
  const f=scenario();
  f.expiredLogin=true;
  await f.tick();
  assert.equal(f.job.resume,'registering');
  assert.equal(f.submissions,0);
  f.expiredLogin=false;
  await assert.rejects(f.tick(),/lost/);
  await f.tick();
  await f.tick();
  assert.equal(f.submissions,1);
  assert.equal(f.job.phase,'unconfirmed');
});

test('商城确认完成但成功数不足或仍有失败，停止读取并核对原单，不下载或签收',async()=>{
  for(const row of [{...record,successCount:0},{...record,failureCount:1}]){
    const f=scenario();
    f.confirmed=true;
    f.record=row;
    for(let i=0;i<3;i++)await f.tick();
    assert.equal(f.job.phase,'rejected');
    assert.equal(f.job.waitingRevision,2);
    assert.equal(f.historyReads,2);
    assert.equal(f.submissions,1);
    assert.equal(f.downloads,0);
    assert.equal(f.signing,0);
    assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER']);
  }
});

test('商城下载超时可继续原单，确认缺卷后即使等待回执丢失也不再下载',async()=>{
  const f=scenario();
  f.confirmed=true;
  f.timeout=true;
  await assert.rejects(f.tick(),/timeout/);
  assert.equal(f.job.phase,'downloading');
  assert.deepEqual(f.events,['RUNNING']);
  f.timeout=false;
  f.loseWait=true;
  await assert.rejects(f.tick(),/wait receipt lost/);
  assert.equal(f.job.phase,'rejected');
  assert.equal(f.job.bound.id,'11');
  f.loseWait=false;
  for(let i=0;i<3;i++)await f.tick();
  assert.equal(f.job.waitingRevision,f.lostRevision);
  assert.equal(f.historyReads,3);
  assert.equal(f.submissions,1);
  assert.equal(f.downloads,2);
  assert.equal(f.signing,0);
  assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER','WAITING_FOR_USER']);
});

test('提交回执未知且历史记录不完整时保留未确认状态，不据此认领导出',async()=>{
  const f=scenario();
  f.record={...record,successCount:0};
  await assert.rejects(f.tick(),/lost/);
  for(let i=0;i<3;i++)await f.tick();
  assert.equal(f.job.phase,'unconfirmed');
  assert.equal(f.job.bound,undefined);
  assert.equal(f.historyReads,2);
  assert.equal(f.submissions,1);
  assert.equal(f.downloads,0);
  assert.equal(f.signing,0);
  assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER']);
});

test('原件被明确拒收后不重复下载上传',async()=>{
  const f=scenario();
  f.job.phase='upload';
  for(let i=0;i<5;i++)await f.tick();
  assert.equal(f.lookups,1);
  assert.equal(f.submissions,0);
  assert.equal(f.job.phase,'rejected');
  assert.deepEqual(f.events,['WAITING_FOR_USER']);
});

test('明确未发出满 125 秒后只核实原单，服务端窗口未满或终态丢包不能清单',async()=>{
  const f=scenario();
  f.expiredLogin=true;
  await f.tick();
  f.time+=125000;
  f.inFlight=true;
  await assert.rejects(f.tick(),/service window/);
  assert.equal(f.job.phase,'noExport');
  f.inFlight=false;
  f.loseEnd=true;
  await assert.rejects(f.tick(),/end not confirmed/);
  assert.equal(f.job.phase,'finish');
  f.loseEnd=false;
  assert.equal(await f.tick(),'noExport');
  assert.equal(f.job,null);
  assert.equal(f.submissions,0);
  assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER','RUNNING','FAILED','FAILED']);
});

test('已发出且回执不明即使超过窗口也不能签未导出证明',async()=>{
  const f=scenario();
  await assert.rejects(f.tick(),/lost/);
  f.time+=125000;
  await f.tick();
  await f.tick();
  assert.equal(f.job.phase,'unconfirmed');
  assert.equal(f.signing,0);
  assert.equal(f.submissions,1);
});

test('授权过期后仅凭本人同设备同单且已释放的中台原回执清理，保留未知状态',async()=>{
  const binding={device_bearer:'opsr.browser.only',employee_id:'e',resource_generation:7,resource_id:'original'};
  const task={...bapeScope,task_id:'order',execution_id:'run'};
  const job={phase:'finish',binding_id:'browser',binding_generation:7,employee_id:'e',bape:true,
    resource_id:'autostart-'+'a'.repeat(32),verifier:'A'.repeat(43),assignment:{...task,
      message_type:'EXECUTION_ASSIGNMENT',source_application:'ops-p4-review'},expires:now()-1,...task};
  const correct={...task,chrome_bape_price:true,binding_id:'browser',resource_generation:7,
    closure_state:'RECEIVED',lease_current:false,status:'FAILED',error_code:'BAPE_NO_EXPORT'};
  let saved='unchanged';
  const tick=change=>couponStep({binding,job,bearer:'registered',signal,now,enableBape:true,
    browser:{permissions:{contains:async()=>false}},persist:async value=>{saved=value;},
    request:async(path,body,token)=>{
      assert.equal(path,'/api/core/v1/automation/resources/original/review-starts');
      assert.equal(token,'registered');
      assert.deepEqual(body,{chrome_bape_status:true,task_id:'order',execution_id:'run',
        code_challenge:createHash('sha256').update(job.verifier).digest('base64url')});
      return {...correct,...change};
    }});
  for(const bad of [{binding_id:'other'},{execution_id:'late'},{resource_generation:8},{task_id:'other'},
      {chrome_rapido_coupon:true},{chrome_bape_price:false},{application_id:'p4-rapido-review'},
      {lease_current:true},{closure_state:'PENDING'},{status:'EXECUTION_COMPLETED'},{error_code:null}]){
    await assert.rejects(tick(bad),/UNCONFIRMED/);
    assert.equal(saved,'unchanged');
  }
  for(const phase of ['unconfirmed','changed','rejected']){
    Object.assign(job,{phase,waitingRevision:2,expires:now()+60000});
    await assert.rejects(tick({}),/UNCONFIRMED/);
    await assert.rejects(tick({status:'EXECUTION_COMPLETED',error_code:null,lease_current:true}),/UNCONFIRMED/);
    assert.equal(saved,'unchanged');
    assert.equal(await tick({status:'EXECUTION_COMPLETED',error_code:null}),'completed');
    assert.equal(saved,null);
    saved='unchanged';
  }
  Object.assign(job,{phase:'finish',waitingRevision:null,expires:now()-1});
  assert.equal(await tick({}),'noExport');
  assert.equal(saved,null);
});

test('撤销本人确认直接阻断，登录恢复后需重新核对账号与原件',async()=>{
  const f=scenario();
  f.scope.export_confirmed=false;
  await assert.rejects(f.tick(),/UNCONFIRMED/);
  f.scope.export_confirmed=true;
  f.login=true;
  await f.tick();
  await f.tick();
  assert.equal(f.submissions,0);
  f.login=false;
  f.scope.standard_sha256='a'.repeat(64);
  await assert.rejects(f.tick(),/UNCONFIRMED/);
  assert.deepEqual(f.events,['RUNNING','WAITING_FOR_USER']);
});

test('原上传被拒后查不到原件，不能重新下载、回传或签收失败',async()=>{
  const f=scenario();
  Object.assign(f.job,{phase:'upload',uploadDeclined:true,closed:true});
  f.missing=true;
  for(let i=0;i<4;i++)await f.tick();
  assert.equal(f.job.phase,'rejected');
  assert.equal(f.lookups,1);
  assert.equal(f.submissions,0);
  assert.equal(f.signing,0);
  assert.deepEqual(f.events,['WAITING_FOR_USER']);
});

test('断线恢复必须核对原先登记的上下架快照',async()=>{
  const f=scenario();
  await assert.rejects(f.tick(),/lost/);
  f.scope.bape_snapshot_sha256='0'.repeat(64);
  await assert.rejects(f.tick(),/UNCONFIRMED/);
  assert.equal(f.submissions,1);
  assert.equal(f.signing,0);
});

// ZIP containing one synthetic container member. Workbook interpretation is P4's job.
const sampleZip=Buffer.from('UEsDBBQAAAAAAAAAIQDuQOUFBwAAAAcAAAAMAAAAZXhhbXBsZS54bHN4Zml4dHVyZVBLAQIUABQAAAAAAAAAIQDuQOUFBwAAAAcAAAAMAAAAAAAAAAAAAACAAQAAAABleGFtcGxlLnhsc3hQSwUGAAAAAAEAAQA6AAAAMQAAAAAA','base64');
const synthetic={...bapeScope,task_id:'1'.repeat(32),execution_id:'2'.repeat(32)};
const canonical=value=>JSON.stringify(value,(_,part)=>part&&typeof part==='object'&&!Array.isArray(part)?
  Object.fromEntries(Object.keys(part).sort().map(key=>[key,part[key]])):part);

// Match only the two synthetic pin inputs. All hashes of ZIP bytes, proofs,
// inventory snapshots, intents and credentials use native WebCrypto.
function pinSample(t){
  const source=readFileSync(new URL('../extension/bape-task.mjs',import.meta.url),'utf8');
  const pins=new Map([[synthetic.task_id+'/'+synthetic.execution_id+'/11',source.match(/const archiveExport='([a-f0-9]{64})'/)[1]],
    [hash(sampleZip),source.match(/const archiveCapture='([a-f0-9]{64})'/)[1]]]);
  const digest=crypto.subtle.digest.bind(crypto.subtle);
  t.mock.method(crypto.subtle,'digest',(algorithm,data)=>{
    const pin=pins.get(new TextDecoder().decode(data));
    return pin&&algorithm==='SHA-256'?Uint8Array.from(Buffer.from(pin,'hex')).buffer:digest(algorithm,data);
  });
}

function archiveCase(){
  const {task_id,execution_id}=synthetic;
  const owner={employee_id:'employee',binding_id:'3'.repeat(32),binding_generation:1};
  const resource={resource_id:'autostart-'+'4'.repeat(32),resource_generation:1};
  const lease={...resource,lease_id:'lease',fencing_token:1};
  const original={...owner,task_id,execution_id,bape:true,phase:'downloading',progress:1,resource_id:resource.resource_id,
    runningRevision:3,waitingRevision:null,resume:'catalog',
    assignment:{...synthetic,...lease,message_type:'EXECUTION_ASSIGNMENT',source_application:'ops-p4-review'},
    verifier:'B'.repeat(43),expires:now()-1,operator:'123',standard:hash('standard'),fileName:record.fileName,
    bound:{id:'11',createTime:'2026-12-21T17:15:58+08:00'},
    intent:{...structuredClone(intent),run_id:task_id,expected_skus:1,expected_parts:1,container_format:'ZIP',
      store_name:'Bape商城',exclusive_operator:true},counts:{...structuredClone(counts),
      selling:{count:1,ids_sha256:hash('selling')}}};
  const inputs={state:'VERIFIED',files:[{sha256:original.standard,role:'frozen_plan_source',file_id:'original'}]};
  const input={...synthetic,...owner,tool:'bape',operation:'price_review',shop_id:'22',store_name:'Bape商城',
    contract_version:'BAPE_STORE22_V1',chrome_bape_price:true,export_confirmed:true,stop_proof_required:true,
    standard_sha256:original.standard,file_archive:{inputs},progress_revision:1,progress_status:'RUNNING',
    bape_export_started:true,bape_intent_sha256:hash(canonical(original.intent)),bape_inventory_sha256:original.counts.sha256,
    bape_snapshot_sha256:hash(canonical(original.counts))};
  const receipt={...synthetic,binding_id:owner.binding_id,binding_generation:1,local_run_id:task_id,
    capture_sha256:hash(sampleZip),result_id:task_id,result_sha256:hash('report'),output_sha256:hash('output'),
    file_archive:{inputs:structuredClone(inputs),state:'VERIFIED',
      output:{state:'VERIFIED',files:[{file_id:'report',sha256:hash('output')}]}}};
  const f={original,input,receipt,after:structuredClone(original.counts),record:{...record},bytes:sampleZip,
    attempt:{verifier:'A'.repeat(43)},requests:0,writes:0,p4:[],events:[],phases:[],reads:[],operator:'123'};
  const expires=new Date(now()+300000).toISOString();
  const device_bearer='p4s.'+createHash('sha256').update('ops-core/bape-archive/v1\0'+f.attempt.verifier).digest('base64url');
  const request=async(path,body,token,_,headers)=>{
    f.requests++;
    if(path.endsWith('/redeem')){
      f.redemptions=(f.redemptions??0)+1;
      if(f.redeemError)throw f.redeemError;
      assert.deepEqual(body,{archive_only:true,code_verifier:f.attempt.verifier});
      return {...synthetic,...resource,archive_only:true,device_bearer,expires_at:expires};
    }
    assert.equal(token,device_bearer);
    if(path.endsWith('/lease-checks'))return {...synthetic,...lease,...owner,archive_only:true,chrome_bape_price:true,...f.leaseExtra,
      execution_target:'EMPLOYEE_AGENT',execution_revision:5,archive_ref:'c'.repeat(32),archive_expires_at:expires,
      lease_expires_at:new Date(now()-1).toISOString()};
    if(path.endsWith('/events')){
      f.events.push(body);
      if(f.lostEvent)throw Error('lost event');
      return {event_id:task_id+'-'+(f.replyRevision??4),dispatch_state:'EXECUTION_COMPLETED',business_validation_required:false,
        closure_state:'RECEIVED',lease_current:false,execution_revision:6,receipt_id:'received'};
    }
    const op=path.split('/').at(-1);
    assert.equal(path,'/api/p4/v1/tasks/'+task_id+'/'+op);
    assert.ok(!Object.keys(headers).some(key=>/^X-P4-(Bape|No-Export|Not-Sent)/.test(key)));
    f.p4.push(op);
    if(op==='input'){
      if(f.lostInput)throw Error('input timeout');
      return input;
    }
    if(op==='bape-capture'){
      assert.equal(f.attempt.work.phase,'upload');
      assert.equal(f.attempt.work.archiveSnapshot,input.bape_snapshot_sha256);
      assert.deepEqual(Buffer.from(await body.get('file').arrayBuffer()),sampleZip);
      assert.deepEqual(JSON.parse(body.get('metadata')),{intent:original.intent,file:f.attempt.work.file,collection_complete:true});
      if(f.uploadError)throw f.uploadError;
      return receipt;
    }
    if(op==='bape-result'){
      assert.equal(body,undefined);
      if(f.resultError)throw f.resultError;
      return receipt;
    }
    if(op==='stop-credential'){
      assert.equal(body,f.attempt.verifier);
      const key=Buffer.alloc(32,7);
      return {key:key.toString('base64url'),key_id:'task-v1-'+hash(key),
        scope:{...synthetic,...lease,store_id:'22',input_sha256:original.standard}};
    }
    assert.equal(op,'stop-proof');
    assert.equal(body.payload.version,'P4_STOP_V1');
    if(f.proofError)throw f.proofError;
    return {task_id,execution_id,state:'RECORDED',proof_sha256:hash(canonical(body))};
  };
  const openMerchant=async(_,__,operator)=>{
    assert.equal(operator,'123');
    return {operator:f.operator,history:async()=>{f.reads.push('history');return history(f.record);},
      download:async id=>{assert.equal(id,'11');f.reads.push('download');return f.bytes;},
      inventory:async()=>{f.reads.push('inventory');return f.after;},submit:()=>assert.fail('unexpected export')};
  };
  f.tick=()=>archiveStep({original,attempt:f.attempt,request,now,signal,openMerchant,
    browser:{permissions:{contains:async()=>true}},persist:async next=>{
      f.writes++;
      f.attempt=structuredClone(next);
      if(next.work?.phase&&f.phases.at(-1)!==next.work.phase)f.phases.push(next.work.phase);
    }});
  return f;
}

test('原表只读预检超时后还能续办，首次原文件下载后禁止从头再读',async t=>{
  pinSample(t);
  const f=archiveCase();
  f.lostInput=true;
  await assert.rejects(f.tick(),/input timeout/);
  assert.equal(f.attempt.readStarted,undefined);
  f.lostInput=false;
  f.after.sha256=hash('changed');
  await assert.rejects(f.tick(),/BAPE_CHANGED/);
  assert.equal(f.attempt.readStarted,true);
  await assert.rejects(f.tick(),/UNCONFIRMED/);
  assert.deepEqual(f.reads,['history','download','history','inventory']);
});

test('新授权只核对原件、复查库存并上传一次，终态仅上报执行完成第四版',async t=>{
  pinSample(t);
  const f=archiveCase();
  assert.equal(await f.tick(),'completed');
  assert.deepEqual(f.p4,['input','bape-capture','stop-credential','stop-proof']);
  assert.deepEqual(f.reads,['history','download','history','inventory']);
  assert.deepEqual(f.phases,['upload','archived','proof','finish']);
  assert.equal(f.events.length,1);
  const [done]=f.events;
  assert.equal(done.status,'EXECUTION_COMPLETED');
  assert.equal(done.event_id,synthetic.task_id+'-4');
  assert.equal(done.event_revision,4);
  assert.equal(done.progress,100);
  assert.equal(done.result_ref,synthetic.task_id);
  assert.equal(f.attempt.received,true);
});

test('第三版恢复的原单上传回执丢失后只读回，不重复采集且只发送第四版完成事件',async t=>{
  pinSample(t);
  const f=archiveCase();
  f.uploadError=Error('lost');
  await assert.rejects(f.tick(),/lost/);
  assert.equal(f.attempt.work.phase,'upload');
  assert.equal(f.events.length,0);
  assert.equal(await f.tick(),'completed');
  assert.equal(f.input.progress_revision,1);
  assert.deepEqual(f.p4,['input','bape-capture','bape-result','stop-credential','stop-proof']);
  assert.deepEqual(f.reads,['history','download','history','inventory']);
  assert.equal(f.events.length,1);
  const [done]=f.events;
  assert.equal(done.event_revision,4);
  assert.equal(done.event_id,synthetic.task_id+'-4');
  assert.equal(done.status,'EXECUTION_COMPLETED');
  assert.equal(done.progress,100);
  assert.equal(done.result_ref,synthetic.task_id);
  assert.equal(f.attempt.received,true);
});

test('等待未清、异常修订或归档进度覆盖原事件号，兑换新授权前即拒绝',async()=>{
  for(const change of [
    f=>{delete f.original.runningRevision;delete f.original.waitingRevision;},
    f=>{delete f.original.runningRevision;},f=>{delete f.original.waitingRevision;},
    f=>{f.original.runningRevision=1;delete f.original.waitingRevision;},
    ...[null,false,0,1,2,4,5,-1,1.5,'1','3'].map(r=>f=>{f.original.runningRevision=r;}),
    ...[undefined,false,0,'',2,4].map(w=>f=>{f.original.waitingRevision=w;}),
    ...[undefined,'login','catalog','upload'].map(phase=>f=>{Object.assign(f.original,{phase,resume:'downloading'});}),
    f=>{f.attempt.work={runningRevision:3,waitingRevision:null};},
    f=>{f.attempt.work={waitingRevision:null};}
  ]){
    const f=archiveCase();
    change(f);
    const before=structuredClone(f.attempt);
    await assert.rejects(f.tick(),/UNCONFIRMED/);
    assert.equal(f.requests,0);
    assert.equal(f.writes,0);
    assert.deepEqual(f.reads,[]);
    assert.deepEqual(f.attempt,before);
  }
});

test('已恢复原单收到第二版旧回执不能判完成，归档终态也不重发',async t=>{
  pinSample(t);
  const f=archiveCase();
  f.replyRevision=2;
  await assert.rejects(f.tick(),/UNCONFIRMED/);
  assert.equal(f.attempt.received,undefined);
  assert.equal(f.attempt.finalSent,true);
  await assert.rejects(f.tick(),/UNCONFIRMED/);
  assert.equal(f.events.length,1);
  assert.equal(f.events[0].event_revision,4);
});

test('上传超时或拒绝后只查原结果，即使提示可补交也不再下载、上传、签拒绝或发送失败',async t=>{
  pinSample(t);
  for(const status of [504,413,422]){
    const f=archiveCase();
    f.uploadError=Object.assign(Error('upload'),{status});
    await assert.rejects(f.tick(),/upload/);
    assert.equal(f.attempt.work.phase,'upload');
    for(const fields of [{status:409,retryCapture:true},{status:422,captureRejected:true},{status:504}]){
      f.resultError=Object.assign(Error('not confirmed'),fields);
      await assert.rejects(f.tick(),/not confirmed/);
    }
    assert.deepEqual(f.p4,['input','bape-capture','bape-result','bape-result','bape-result']);
    assert.deepEqual(f.reads,['history','download','history','inventory']);
    assert.deepEqual(f.events,[]);
    assert.equal(f.attempt.work.phase,'upload');
    f.resultError=undefined;
    assert.equal(await f.tick(),'completed');
    assert.deepEqual(f.p4.slice(5),['bape-result','stop-credential','stop-proof']);
  }
});

test('原单、意图、快照、标准表、导出和复核任一不符即停，不落拒绝或无导出状态',async t=>{
  pinSample(t);
  for(const change of [
    f=>{f.original.bound.id='12';},f=>{f.original.progress=2;},
    f=>{f.original.intent.expected_skus=2;},f=>{f.original.counts.selling.ids_sha256=undefined;},
    f=>{f.original.intent.baseline_ids=['11'];},f=>{f.original.standard=undefined;},
    f=>{f.input.bape_snapshot_sha256=undefined;},f=>{f.input.bape_export_started=false;},
    f=>{f.input.bape_inventory_sha256=hash('other');},f=>{f.input.bape_intent_sha256=hash('other');},
    f=>{f.input.file_archive.inputs.files[0].sha256=hash('other');},f=>{f.input.binding_generation=2;},
    f=>{f.operator='124';},f=>{f.record.id=13;},f=>{f.record.fileName='other.zip';},
    f=>{f.record.createTime='2026-12-21 17:15:59';},f=>{f.record.successCount=0;},
    f=>{f.bytes=Buffer.from(sampleZip);f.bytes[11]^=1;},f=>{f.bytes=Buffer.alloc(22);},
    f=>{f.after.selling.ids_sha256=hash('swap');},f=>{f.after.sha256=hash('price');},
    f=>{f.original.rejection={reason:'INVENTORY_CHANGED'};},f=>{f.original.noExport=true;},
    ...['start','catalog','submitting','registering','exporting','login','noExport','changed','rejected','unconfirmed']
      .map(phase=>f=>{f.attempt.work={phase};})
  ]){
    const f=archiveCase();
    change(f);
    const prior=structuredClone(f.attempt.work);
    await assert.rejects(f.tick(),/BAPE_(UNCONFIRMED|CHANGED)|CATALOG_(ARCHIVE|CHANGED|INCOMPLETE)/,String(change));
    assert.ok(f.p4.every(op=>op==='input'));
    assert.deepEqual(f.events,[]);
    assert.deepEqual(f.attempt.work,prior);
  }
});

test('原单复查回执须核对签收文件，归档凭证不能替换为其他证明，终态丢失不得重发',async t=>{
  pinSample(t);
  const f=archiveCase();
  f.receipt.file_archive.inputs.files[0].file_id='other';
  await assert.rejects(f.tick(),/UNCONFIRMED/);
  assert.equal(f.attempt.work.phase,'upload');
  f.receipt.file_archive.inputs.files[0].file_id='original';
  f.proofError=Error('lost proof');
  await assert.rejects(f.tick(),/lost proof/);
  const proof=f.attempt.work.proof;
  proof.payload.version='P4_BAPE_NO_EXPORT_V1';
  await assert.rejects(f.tick(),/UNCONFIRMED/);
  assert.equal(f.p4.filter(op=>op==='stop-proof').length,1);
  proof.payload.version='P4_STOP_V1';
  f.proofError=undefined;
  f.lostEvent=true;
  await assert.rejects(f.tick(),/lost event/);
  await assert.rejects(f.tick(),/UNCONFIRMED/);
  assert.equal(f.p4.filter(op=>op==='stop-credential').length,1);
  assert.equal(f.events.length,1);
  assert.equal(f.attempt.received,undefined);
});

test('恢复时原上传记录或复核依据变动，停止在结果查询之前',async t=>{
  pinSample(t);
  const f=archiveCase();
  f.uploadError=Error('lost');
  await assert.rejects(f.tick(),/lost/);
  const sent=structuredClone(f.attempt);
  for(const invalidate of [
    work=>{work.archiveSnapshot=hash('other');},work=>{work.archiveIntent=undefined;},
    work=>{work.archiveInput='';},work=>{work.file.task_id='12';},
    work=>{work.capture=work.file.sha256=hash('other');},work=>{work.file.workbook_count=2;},
    work=>{work.file.created_at=work.file.downloaded_at;},work=>{work.closed=false;},
    work=>{work.index=0;work.phase='finish';},work=>{work.phase='proof';},
  ]){
    f.attempt=structuredClone(sent);
    invalidate(f.attempt.work);
    await assert.rejects(f.tick(),/UNCONFIRMED/);
  }
  assert.deepEqual(f.p4,['input','bape-capture']);
  assert.deepEqual(f.events,[]);
});

// Exercise the real page function through the same document-bound bridge.
async function inventoryFixture(total=2001){
  const origin='https://weisas-admin.baozun.com';
  const location=new URL(origin+'/newframe/#/commodity/price');
  const url=origin+'/api/storeprice/list.json';
  const f={operator:123,store:22,reads:[],products:[],writes:0,allowed:true,document:'same',url};
  let observed;
  class PerformanceObserver {
    observe(){observed=[];}
    takeRecords(){return observed;}
    disconnect(){observed=null;}
  }
  const page=(number,size,total,list)=>({statusCode:'100010',data:{list,
    paginator:{page:number,pageSize:size,totalCount:total,totalPages:Math.ceil(total/size),hasNextPage:number*size<total}}});
  const service={
    'ShopInformation/queryShopDetails':()=>({statusCode:100010,data:{id:f.store,name:'Bape商城'}}),
    'user/fetchUserInfo':()=>({statusCode:100010,data:{id:f.operator}}),
    'property/getGoodsList':({page:n,pageSize,listStatus})=>{
      f.products.push([n,pageSize,listStatus]);
      if(f.failProduct)throw {status:504};
      return listStatus==='2'?page(n,pageSize,1,[{id:1,code:'A'}]):page(n,pageSize,0,[]);
    },
    'goods/exportGoods':()=>{f.writes++;throw {status:504};},
    'goods/fetchGoodsPriceList':({page:n,pageSize})=>{
      f.reads.push([n,pageSize]);
      const offset=(n-1)*pageSize;
      const data=page(n,pageSize,total,Array.from({length:Math.min(pageSize,total-offset)},(_,i)=>({
        skuId:offset+i+1,skuCode:'A'+(offset+i+1),itemCode:'A',storeSalePrice:'10.01',skuStatus:1
      })));
      const timing={name:url,startTime:15,responseStatus:200};
      observed.push(timing);
      return f.read?f.read(n,data,timing,observed):data;
    }
  };
  const models={};
  for(const [name,run] of Object.entries(service)){
    const namespace=name.split('/')[0];
    const model=models[namespace]??={namespace,effects:{}};
    model.effects[name]=function*({payload},{select,call}){
      if(namespace==='user')yield select();
      yield call(run,namespace==='user'?{appId:1}:payload);
    };
  }
  const run=runInNewContext('('+bapePage.toString()+')',{location,PerformanceObserver,performance:{now:()=>10},
    g_app:{_models:Object.values(models)}});
  const browser={permissions:{contains:async()=>f.allowed},
    tabs:{query:async()=>[{id:1,status:'complete',url:location.href}]},
    scripting:{executeScript:async({args,target})=>{
      if(args[0]!=='identity')assert.deepEqual(target,{tabId:1,documentIds:['same']});
      const result=await run(...args);
      return [{frameId:0,documentId:f.document,result}];
    }}};
  const site=await openBape(browser,signal,'123');
  f.inventory=()=>site.inventory(async()=>f.checkpoint?.());
  f.submit=site.submit;
  f.pages=()=>f.reads.map(([page])=>page);
  return f;
}

test('规格 500 条一页，商品仍 100；全量 209732 条必须含第 420 页的 232 条',async()=>{
  const f=await inventoryFixture(209732);
  const snapshot=await f.inventory();
  assert.deepEqual(f.products,[[1,100,'2'],[1,100,'1']]);
  assert.deepEqual(f.reads,Array.from({length:420},(_,i)=>[i+1,500]));
  assert.equal(snapshot.skus.count,209732);
  assert.equal(f.writes,0);
});

test('同一份商品和规格按旧版 100 条分组与新版 500 条分页的完整库存快照一致',async()=>{
  const total=2001,rows=[];
  for(let start=0;start<total;start+=100){
    for(let i=start;i<Math.min(start+100,total);i++)rows.push([String(i+1),'A'+(i+1),'A',1001,true]);
  }
  rows.sort(([a],[b])=>a<b?-1:a===b?0:1);
  const old={selling:{count:1,ids_sha256:hash(JSON.stringify(['1']))},warehouse:{count:0},skus:{count:total},
    sha256:hash(JSON.stringify([[['1','A']],rows]))};
  const current=await (await inventoryFixture(total)).inventory();
  assert.deepEqual(current,old);
  assert.equal(hash(JSON.stringify(current)),hash(JSON.stringify(old)));
});

test('单页 504 保留相邻成功页，按同一页补读一次，摘要等于未中断读取',async()=>{
  const baseline=await (await inventoryFixture()).inventory();
  for(const [failed,mode] of [[1,'thrown'],[2,'status'],[3,'timing'],[4,'empty'],[5,'timing']]){
    const f=await inventoryFixture();
    let once=true;
    f.read=(n,data,timing)=>{
      if(n!==failed||!once)return data;
      once=false;
      if(mode==='thrown')throw {response:{status:504}};
      if(mode==='status')return {status:504};
      timing.responseStatus=504;
      if(mode==='empty')return null;
      throw new TypeError('network');
    };
    assert.deepEqual(await f.inventory(),baseline);
    const pages=[1,2,3,4,5];
    pages.splice(failed===1?1:failed===5?5:4,0,failed);
    assert.deepEqual(f.pages(),pages);
    assert.equal(f.products.length,2);
    assert.equal(f.writes,0);
  }
});

test('再次 504、多页异常、授权或身份变化均停止，不从头读取',async()=>{
  for(const mode of ['again','multiple','employee','shop','lease','permission','document']){
    const f=await inventoryFixture();
    f.read=(n,data)=>{
      if(n!==3&&!(mode==='multiple'&&n===4))return data;
      if(mode==='shop')f.store=23;
      if(mode==='employee')f.operator=124;
      if(mode==='lease')f.checkpoint=()=>{throw Error('lease');};
      if(mode==='permission')f.allowed=false;
      if(mode==='document')f.document='other';
      throw {status:504};
    };
    await assert.rejects(f.inventory(),/BAPE_|lease/);
    assert.deepEqual(f.pages(),mode==='again'?[1,2,3,4,3]:[1,2,3,4],mode);
  }
});

test('没有确证的超时、不同请求、登录或数据错误不能补读，商品查询和导出均不重试',async()=>{
  for(const mode of ['missing','other','stale','extra','login','denied','malformed','business','abort']){
    const f=await inventoryFixture();
    f.read=(n,data,timing,entries)=>{
      if(n!==3)return data;
      if(mode==='missing')throw Error('504 Gateway Timeout');
      timing.responseStatus=504;
      if(mode==='other')timing.name=f.url+'.other';
      if(mode==='stale')timing.startTime=9;
      if(mode==='extra')entries.push({...timing,responseStatus:200});
      if(mode==='login')return {statusCode:'110101'};
      if(mode==='denied')throw {response:{status:403}};
      if(mode==='malformed'){data.data.list.pop();return data;}
      if(mode==='business')return {statusCode:504};
      if(mode==='abort')throw {name:'AbortError'};
      throw new TypeError('network');
    };
    await assert.rejects(f.inventory(),mode==='login'?/BAPE_LOGIN/:/BAPE_UNCONFIRMED/);
    assert.deepEqual(f.pages(),[1,2,3,4]);
  }
  const f=await inventoryFixture();
  f.failProduct=true;
  await assert.rejects(f.inventory(),/BAPE_UNCONFIRMED/);
  assert.equal(f.products.length,1);
  await assert.rejects(f.submit(),/BAPE_UNCONFIRMED/);
  assert.equal(f.writes,1);
});

test('补读页必须满足页号、页数、总量、页长、末页、唯一性和商品归属',async()=>{
  for(const fault of ['page','pages','total','size','next','short','duplicate','owner','price']){
    const f=await inventoryFixture();
    let once=true;
    f.read=(n,data)=>{
      if(n!==3)return data;
      if(once){once=false;throw {status:504};}
      const {paginator,list}=data.data;
      if(fault==='page')paginator.page=2;
      if(fault==='pages')paginator.totalPages=21;
      if(fault==='total')paginator.totalCount+=1;
      if(fault==='size')paginator.pageSize=100;
      if(fault==='next')paginator.hasNextPage=false;
      if(fault==='short')list.pop();
      if(fault==='duplicate')list[0].skuId=1;
      if(fault==='owner')list[0].itemCode='B';
      if(fault==='price')list[0].storeSalePrice='1.001';
      return data;
    };
    await assert.rejects(f.inventory(),/BAPE_(CHANGED|DUPLICATE|UNCONFIRMED)/);
    assert.equal(f.pages().filter(n=>n===3).length,2);
  }
});

test('原件时点核价仅在新授权和服务端口径相同才执行，不重扫后续清单',async t=>{
  pinSample(t);
  for(const mismatch of [{},{bape_export_snapshot:false},{bape_export_snapshot:'true'}]){
    const f=archiveCase();
    f.attempt.snapshot=true;
    f.leaseExtra=mismatch;
    await assert.rejects(f.tick());
    assert.deepEqual(f.reads,[]);
    assert.deepEqual(f.p4,[]);
  }
  const f=archiveCase();
  f.attempt.snapshot=true;
  f.leaseExtra={bape_export_snapshot:true};
  f.after.sha256=hash('later changes');
  assert.equal(await f.tick(),'completed');
  assert.deepEqual(f.reads,['history','download','history']);
  assert.deepEqual(f.p4,['input','bape-capture','stop-credential','stop-proof']);
  assert.deepEqual(f.events.map(e=>e.event_revision),[4]);
  const bad=archiveCase();
  bad.attempt.snapshot=true;
  bad.leaseExtra={bape_export_snapshot:true};
  bad.bytes=new Uint8Array([1,2,3]);
  await assert.rejects(bad.tick());
  assert.deepEqual(bad.p4,['input']);
  assert.deepEqual(bad.events,[]);
});

test('原件授权兑换和收尾请求先记发送，超时或拒绝后不重放',async t=>{
  pinSample(t);
  for(const stage of ['redeem','proof'])for(const status of [undefined,403]){
    const f=archiveCase();
    f.attempt.snapshot=true;
    f.leaseExtra={bape_export_snapshot:true};
    f[stage+'Error']=Object.assign(Error('unconfirmed'),{status});
    await assert.rejects(f.tick(),/unconfirmed/);
    assert.equal(f.attempt[stage+'Sent'],true);
    delete f[stage+'Error'];
    await assert.rejects(f.tick());
    assert.equal(f.redemptions,1);
    assert.equal(f.p4.filter(op=>op==='stop-proof').length,stage==='proof'?1:0);
    assert.equal(f.p4.filter(op=>op==='bape-capture').length,stage==='proof'?1:0);
    assert.deepEqual(f.events,[]);
  }
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
import {couponStep} from '../extension/coupon-task.mjs';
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
  assert.deepEqual(JSON.parse(JSON.stringify(calls)),[{page:1,pageSize:100}]);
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
        for(let i=(n-1)*100;i<Math.min(n*100,201);i++)rows.push([String(duplicate&&i===105?1:i+1),'S'+i,'C',i===105?price:5,true]);
      }
      return response({total:201,pages:3,rows});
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

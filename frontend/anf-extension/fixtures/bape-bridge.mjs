import {readFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';

// Load the exact worker module from the packaged extension. Only synthetic
// requests cross this pipe to the in-process FastAPI test client.
const {couponStep}=await import(pathToFileURL(process.argv[2]));
const runtimeVersion=JSON.parse(readFileSync(new URL('./manifest.json',pathToFileURL(process.argv[2])),'utf8')).version;
const input=createInterface({input:process.stdin})[Symbol.asyncIterator]();
const read=async()=>JSON.parse((await input.next()).value);
const {tid,zip,expire,swap,reject,gateway}=await read();
let offset=0,registered=false,proofCalls=0;
const origin='https://weisas-admin.baozun.com';
globalThis.location=new URL(origin+'/newframe/#/commodity/commoditylibrary');
const code='ABCDEFGHIJKLM';
const actualTimeout=globalThis.setTimeout;
globalThis.setTimeout=(fn,ms)=>actualTimeout(fn,ms).unref();
const owner={employee_id:'owner',binding_id:'b'.repeat(32),binding_generation:7};
const binding={...owner,resource_id:'browser',resource_generation:7,device_bearer:'opsr.'+owner.binding_id+'.synthetic'};
const task={task_id:tid,brand_id:'b3fcfcc319ba669fae2a92780cc62601',application_id:'p4-bape-price-verification'};
const execution={...task,execution_id:'execution'};
const resource={resource_id:'autostart-'+'a'.repeat(32),resource_generation:1};
const lease={...resource,lease_id:'lease',fencing_token:2};
const assignment={...execution,lease_id:'lease',fencing_token:2,message_type:'EXECUTION_ASSIGNMENT',source_application:'ops-p4-review'};
const signal=new AbortController().signal;
const headersOf=data=>Object.fromEntries(Object.entries(data).filter(([name])=>name.startsWith('X-P4-')));
let submits=0,downloads=0,uploads=0,created,job={...owner,phase:'poll',verifier:'A'.repeat(43)};
const events=[];
const page=list=>({list,paginator:{totalCount:list.length,page:1,totalPages:list.length?1:0,hasNextPage:false}});
const reply=(url,value)=>({status:200,url,ok:true,redirected:false,text:async()=>JSON.stringify(value),json:async()=>value});
const services={
  'ShopInformation/queryShopDetails':()=>({id:22,name:'Bape商城'}),
  'user/fetchUserInfo':()=>({id:123}),
  'property/getGoodsList':p=>{
    assert.ok(['1','2'].includes(p.listStatus));
    assert.deepEqual(p,{page:1,pageSize:100,orderList:[{property:'id',direction:'DESC'}],listStatus:p.listStatus});
    const selling=p.listStatus==='2';
    if(!swap)return page(selling?[{id:1,code}]:[]);
    return page([selling===(submits===0)?{id:1,code}:{id:3,code:'BCDEFGHIJKLMN'}]);
  },
  'goods/fetchGoodsPriceList':p=>{
    assert.deepEqual(p,{page:1,pageSize:500});
    return page([{skuId:2,skuCode:code+'01',itemCode:code,skuStatus:1,storeSalePrice:reject?'12.32':'12.31'}]);
  },
  'goods/exportGoods':p=>{
    assert.deepEqual(p,{type:'2'});
    assert.equal(++submits,1);
    created=new Date(Date.now()-2853).toISOString();
  },
  'codePool/getHistory':p=>{
    assert.equal(p.eventType,102);
    return page(submits?[{id:101,storeId:22,userId:123,createTime:created,eventType:102,eventStatus:3,
      queryContent:'{"type":2,"storeId":22}',fileName:'catalog.zip',fileResult:true,successCount:swap?2:1,failureCount:0}]:[]);
  },
  'codePool/getHistoryFile':id=>{
    assert.equal(id,'101');
    downloads++;
    return new Blob([Buffer.from(zip,'base64')]);
  }
};
const names=[...new Set(Object.keys(services).map(k=>k.split('/')[0]))];
globalThis.g_app={_models:names.map(namespace=>({namespace,effects:Object.fromEntries(
  Object.entries(services).filter(([key])=>key.startsWith(namespace+'/')).map(([key,service])=>
    [key,function*({payload},{call,select}){
      if(namespace==='user')yield select();
      yield call(async body=>{
        if(expire&&registered&&key==='user/fetchUserInfo')return {statusCode:'110101'};
        const data=service(body);
        return data instanceof Blob?data:{statusCode:'100010',msg:'success',data};
      },namespace==='user'?{appId:1}:payload);
      assert.fail('No merchant view updates');
    }])
)}))};
globalThis.fetch=async(url,init)=>{
  assert.equal(new URL(url).origin,'https://rscsiyu-sit.baozun.com');
  assert.equal(init.credentials,'omit');
  assert.ok(!Object.hasOwn(init.headers,'Cookie'));
  const path=new URL(url).pathname;
  if(path.startsWith('/api/p4/v1/')){
    let body=init.body;
    if(body instanceof FormData){
      assert.equal(init.method,'PUT');
      assert.equal(++uploads,1);
      body={file:Buffer.from(await body.get('file').arrayBuffer()).toString('base64'),metadata:body.get('metadata')};
    }
    if(gateway&&path.endsWith('bape-capture'))
      return {...reply(url,{}),ok:false,status:gateway};
    if(gateway&&path.endsWith('bape-result'))
      return {...reply(url,{detail:'BAPE_CAPTURE_NOT_RECEIVED'}),ok:false,status:409};
    console.log(JSON.stringify({path,body,headers:headersOf(init.headers),method:init.method}));
    const result=await read();
    if(path.endsWith('/progress'))registered=true;
    if(path.endsWith('bape-capture'))throw Error('interrupted');
    if(reject&&path.endsWith('bape-result'))return {...reply(url,result),ok:false,status:422};
    if((swap||reject)&&path.endsWith('stop-proof')&&++proofCalls===1)throw Error('lost proof ack');
    return reply(url,result);
  }
  if(path.endsWith('/lease-checks')&&gateway===413&&uploads===1&&job.phase==='upload'&&offset===0){
    offset=1;
    throw Error('offline after refusal');
  }
  const body=init.body&&JSON.parse(init.body);
  let result;
  if(path.endsWith('review-starts')){
    if(gateway&&body.chrome_bape_status){
      assert.equal(body.task_id,tid);
      return {...reply(url,{error:{code:'REVIEW_SESSION_APPROVAL_CONFLICT'}}),status:409,ok:false};
    }
    assert.equal(body.chrome_bape_price,true);
    assert.ok(!body.chrome_rapido_coupon);
    result={available:true,...execution,chrome_bape_price:true};
  }else if(path.endsWith('/redeem')){
    const token=createHash('sha256').update('ops-core/p4-review/session\0'+body.code_verifier).digest('base64url');
    result={...task,...resource,device_bearer:'p4s.'+token,expires_at:new Date(Date.now()+600000).toISOString()};
  }else if(path.endsWith(resource.resource_id))result={...resource,revision:1,runtime_version:runtimeVersion};
  else if(path.endsWith('/heartbeats'))result={...resource,revision:2};
  else if(path.endsWith('/claims'))result={assignment};
  else if(path.endsWith('/lease-checks'))result={...owner,...execution,...lease,execution_target:'EMPLOYEE_AGENT',
    chrome_bape_price:true,execution_revision:3};
  else if(path.endsWith('/lease-renewals'))result={...lease,execution_id:'execution',revision:4,lease_expires_at:new Date(Date.now()+600000).toISOString()};
  else if(path.endsWith('/events')){
    if(body.status==='FAILED'){
      assert.equal(body.error_code,expire?'BAPE_NO_EXPORT':'BAPE_EXPORT_REJECTED');
      assert.equal(body.result_ref,null);
    }
    events.push(body.status);
    const final=body.status==='EXECUTION_COMPLETED'||body.status==='FAILED';
    result={event_id:body.event_id,dispatch_state:body.status,business_validation_required:false,receipt_id:'ack',
      execution_revision:4+events.length,lease_current:!final,closure_state:final?'RECEIVED':null};
  }else assert.fail(path);
  return reply(url,result);
};
const browser={
  permissions:{contains:async grant=>grant.origins[0]===origin+'/*'},
  tabs:{query:async()=>[{id:8,status:'complete',url:location.href}]},
  scripting:{executeScript:async({func,args,world})=>{
    assert.equal(world,'MAIN');
    const result=await func(...JSON.parse(JSON.stringify(args,(_,v)=>v===null?undefined:v)));
    assert.ok(!Object.hasOwn(result,'headers'));
    return [{frameId:0,documentId:'doc',result}];
  }}
};
const run=()=>couponStep({binding,bearer:'synthetic',job,signal,browser,now:()=>Date.now()+offset,enableBape:true,
  persist:async next=>{job=structuredClone(next);}});
if(gateway){
  await run();
  if(gateway===413)assert.equal(offset,1);
  assert.equal(job.uploadDeclined,true);
  await run();
  assert.equal(job.phase,'rejected');
  await run();
  assert.equal(job.phase,'rejected');
  assert.deepEqual(events,['RUNNING','WAITING_FOR_USER']);
}else if(swap||reject){
  if(reject){
    await assert.rejects(run(),/interrupted/);
    assert.equal(job.phase,'upload');
  }
  await assert.rejects(run(),/lost proof ack/);
  assert.equal(job.phase,'proof');
  assert.equal(job.noExport,false);
  assert.equal(await run(),'exportRejected');
  assert.equal(proofCalls,2);
  assert.deepEqual(events,['RUNNING','FAILED']);
}else if(expire){
  await run();
  assert.equal(job.phase,'login');
  assert.equal(job.resume,'registering');
  offset=125000;
  assert.equal(await run(),'noExport');
  assert.deepEqual(events,['RUNNING','WAITING_FOR_USER','RUNNING','FAILED']);
}else{
  await assert.rejects(run(),/interrupted/);
  assert.equal(job.phase,'upload');
  assert.equal(await run(),'completed');
  assert.deepEqual(events,['RUNNING','UPLOAD_PENDING','VALIDATING','EXECUTION_COMPLETED']);
}
if(!gateway)assert.equal(job,null);
console.log(JSON.stringify({submits,downloads,uploads,events}));

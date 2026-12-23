import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import test,{mock} from 'node:test';
import {bapeScope} from '../extension/bape-task.mjs';
import {connection} from '../extension/connection.mjs';
import {seal,unseal,vault} from '../extension/vault.mjs';

const version='0.2.10',origin='https://rscsiyu-sit.baozun.com',id='synthetic-extension';
const url=origin+'/workspace/workbench-p4?brand_id='+bapeScope.brand_id;
const desk={id,url,origin,tab:{url,id:6},frameId:0};
const getURL=file=>'chrome-extension://'+id+'/'+file;
const options=getURL('options.html')+'#bape';
const sender={id,url:options,tab:{url:options,id:7},frameId:0};
const employee_id='test-employee',binding_id='c'.repeat(32);
const task={task_id:'a'.repeat(32),execution_id:'b'.repeat(32)};
const message=(operation='inspect',changes={})=>({kind:'bape-closure',operation,
  employee_id,...task,challenge:'1'.repeat(64),...changes});
const binding={employee_id,origin,resource_generation:3,resource_id:'d'.repeat(32),
  device_bearer:'opsd.'+binding_id+'.'+'s'.repeat(43),expires_at:'2025-01-01T00:00:00Z'};
const job={...task,employee_id,binding_id,binding_generation:3,bape:true,phase:'catalog',
  resource_id:'autostart-'+'1'.repeat(32),verifier:'j'.repeat(43),expires:Date.parse(binding.expires_at),
  assignment:{...task,...bapeScope,message_type:'EXECUTION_ASSIGNMENT',source_application:'ops-p4-review',
    lease_id:'e'.repeat(32),fencing_token:1}};
const old={mode:'denied',version:'0.2.8',binding,bapeJob:job,offset:0,handle:'old',polling:true};
const time=Date.parse('2026-01-01T00:00:00Z');
const digest=(value,format)=>createHash('sha256').update(value).digest(format);

// Substitute the incident fingerprint only for the synthetic pair. All other
// task identifiers, proof inputs and vault operations use native WebCrypto.
const nativeDigest=crypto.subtle.digest.bind(crypto.subtle);
test.before(()=>{mock.method(crypto.subtle,'digest',(algorithm,bytes)=>{
  if(algorithm==='SHA-256' && new TextDecoder().decode(bytes)===task.task_id+'/'+task.execution_id){
    return Uint8Array.from(Buffer.from('c66de7ea02ca183e2bbb1ac9508d38be87c3edd6020fe901525c486a93fd7468','hex')).buffer;
  }
  return nativeDigest(algorithm,bytes);
});});
test.after(()=>mock.restoreAll());

function fixture(record=old,installed=version) {
  const calls=[],opened=[],saved=[],alarms=[];
  const store={
    async load(){return structuredClone(record);},
    async save(value){record=structuredClone(value);saved.push(record);},
    async clear(){calls.push('unexpected clear');}
  };
  const gate={readers:new Set(),changing:false};
  const run=connection({store,gate,enableBape:true,version:installed,now:()=>time,
    coupon:async()=>calls.push('unexpected assignment'),schedule:async on=>alarms.push(on),
    openTab:async page=>opened.push(page),forgetSites:async()=>calls.push('unexpected revoke'),
    request:async(url,options)=>{calls.push({url,options});throw Error();}});
  return {run,store,gate,calls,opened,saved,alarms,send:m=>run('bape-closure',m)};
}

test('0.2.8 加密登记原位升级，仅同源本人原单在确认时获得一次收尾用途的证明',async t=>{
  const handlers=[],opened=[],badges=[];
  let disk=await seal(old),writes=0;
  const event={addListener(){}};
  globalThis.chrome={
    runtime:{id,getURL,getManifest:()=>({version}),onConnect:event,onStartup:event,onInstalled:event,
      onMessage:{addListener:handler=>handlers.push(handler)}},
    tabs:{onRemoved:event,create:async page=>opened.push(page),query:async()=>[desk.tab],
      sendMessage:async(_id,m)=>{assert.equal(m.kind,'bape-availability');return {person:employee_id,items:[]};}},
    alarms:{onAlarm:event,get:async()=>undefined,create:async()=>{}},
    action:{setBadgeText:async value=>badges.push(value)},permissions:{contains:async()=>true}
  };
  t.after(()=>{delete globalThis.chrome;});
  t.mock.method(vault,'load',async()=>unseal(disk));
  t.mock.method(vault,'save',async value=>{disk=await seal(value);writes++;});
  t.mock.method(vault,'clear',async()=>assert.fail('不清理旧记录'));
  t.mock.method(globalThis,'fetch',async()=>assert.fail('收尾不能发出任何设备请求'));
  await import('../extension/worker.mjs');
  const send=(m,from=desk)=>new Promise((resolve,reject)=>{
    let responded=false;
    const results=handlers.map(fn=>fn(m,from,row=>{responded=true;resolve(structuredClone(row));}));
    if(!responded&&!results.includes(true))reject(Error('rejected'));
    assert.ok(results.filter(Boolean).length<=1);
  });
  const page=target=>({...desk,url:target,tab:{...desk.tab,url:target}});
  for(const from of [sender,{...desk,id:'other'},{...desk,frameId:1},{...desk,origin:'https://invalid.test'},
    {...desk,tab:{id:1,url:origin}}, {...desk,tab:{...desk.tab,pendingUrl:origin}},
    {...desk,documentLifecycle:'prerender'},page(origin+'/downloads'),page(url+'&brand_id='+bapeScope.brand_id),
    page(url.replace('workbench-p4','workbench-p3')),page(url.replace(bapeScope.brand_id,'a'.repeat(32)))]){
    await assert.rejects(send(message('received'),from),/rejected/);
  }
  for(const change of [{extra:true},{operation:'other'},{action:'clear'},{task_id:''},{employee_id:'a b'},
    {execution_id:'ABCD'},{challenge:'A'.repeat(64)},{challenge:'x'.repeat(64)},{challenge:'a'.repeat(63)}]){
    await assert.rejects(send(message('confirm',change)),/rejected/);
  }
  assert.deepEqual(await send(message()),{ok:true});
  assert.deepEqual(await send({kind:'bape-connect'},sender),{ok:false});
  const confirm=message('confirm');
  const taskProof=digest(job.verifier,'base64url');
  const proof=createHmac('sha256',digest(binding.device_bearer,'hex'))
    .update('ops-core/bape-close/v1\n'+confirm.challenge+'\n'+taskProof).digest('hex');
  assert.deepEqual(await send(confirm),{ok:true,proof});
  assert.notEqual((await send({...confirm,challenge:'2'.repeat(64)})).proof,proof);
  assert.deepEqual(await unseal(disk),old);
  assert.equal(writes,0);
  assert.deepEqual(opened,[]);
  const received=message('received',{challenge:'2'.repeat(64)});
  assert.deepEqual(await Promise.all([send(received),send(received)]),[{ok:true},{ok:true}]);
  assert.equal(writes,1);
  assert.deepEqual(badges,[{text:''}]);
  const archive=await unseal(disk);
  assert.equal(archive.mode,'empty');
  assert.deepEqual(archive.bapeHistory,old);
  assert.equal(archive.binding,undefined);
  assert.equal(archive.bapeJob,undefined);
  assert.deepEqual(opened,[]);
  assert.deepEqual(await send(confirm),{ok:false});
  assert.deepEqual(await send({kind:'bape-connect'},sender),{ok:true});
  assert.equal(opened.length,1);
  const approval=await unseal(disk);
  assert.equal(approval.mode,'approving');
  assert.equal(approval.approver,employee_id);
  assert.equal(approval.version,version);
  assert.ok(opened[0].url.startsWith(origin+'/downloads?device_challenge='+digest(approval.proof,'base64url')));
  assert.deepEqual(await send(received),{ok:true});
  assert.deepEqual(await unseal(disk),approval);
  assert.deepEqual(approval.bapeHistory,old);
  assert.equal(writes,2);
  assert.equal(vault.clear.mock.callCount(),0);
  assert.equal(globalThis.fetch.mock.callCount(),0);
});

test('旧版合并通道及过期未标失效的登记受保护，旧选项不能清除、续用或重领',async()=>{
  const legacy={...old,mode:'active',job,bapeJob:null};
  for(const record of [legacy,old]){
    const f=fixture(record);
    for(const action of ['tick','view','check','clear','connect','revoke','resume']){
      assert.equal((await f.run(action,record.handle)).mode,'closure');
    }
    assert.deepEqual(await f.send(message()),{ok:true});
    assert.deepEqual(await f.store.load(),record);
    assert.equal(f.alarms.every(on=>!on),true);
    assert.deepEqual(f.calls,[]);
    assert.deepEqual(f.opened,[]);
    assert.equal(f.saved.length,0);
  }
});

test('其他同店任务升级仍走原流程，不进入指定原单收尾',async()=>{
  const other={task_id:'2'.repeat(32),execution_id:'3'.repeat(32)};
  const record={...old,mode:'active',bapeJob:{...job,...other,assignment:{...job.assignment,...other}}};
  const f=fixture({...record,mode:'denied'});
  assert.equal((await f.run('view')).mode,'denied');
  assert.deepEqual(await f.send(message('received',other)),{ok:false});
  assert.deepEqual(await f.store.load(),{...record,mode:'denied'});
  const active=fixture({...record,binding:{...binding,expires_at:'2026-01-01T00:10:00Z'}});
  assert.equal((await active.run('view')).mode,'upgrade');
});

test('拒绝错人、错单、跨品牌、登记未过期、任务在途、证据缺失和已开始导出的状态',async()=>{
  const seen=[{employee_id:'other'},{task_id:'d'.repeat(32)},{execution_id:'e'.repeat(32)}];
  const f=fixture();
  for(const change of seen)assert.deepEqual(await f.send(message('received',change)),{ok:false});
  assert.deepEqual(f.saved,[]);
  const invalid=[
    {mode:'revoking'},{version:'0.2.9'},{bapeJob:null},{job:{phase:'poll'}},{job:{phase:'review',task_id:'rapido'}},
    ...[{origin:'https://other.test'},{employee_id:'other'},{resource_generation:4},{expires_at:'2028-01-01T00:00:00Z'},
      {device_bearer:binding.device_bearer.replace('opsd.','opsr.')},{device_bearer:'opsd.'+binding_id+'.1111111111.'+'a'.repeat(43)}]
      .map(change=>({binding:{...binding,...change}})),
    ...[...seen,{verifier:''},{binding_id:'wrong'},{binding_generation:4},{bape:false},{expires:time+1},
      {phase:'submitting'},{phase:'login',resume:'exporting'},{intent:{}},{capture:'pending'},{closed:true},{assignment:null},
      ...[{brand_id:'rapido'},{application_id:'other'},{execution_id:'wrong'},{task_id:'wrong'}]
        .map(change=>({assignment:{...job.assignment,...change}}))].map(change=>({bapeJob:{...job,...change}}))
  ];
  for(const record of [...invalid.map(patch=>({...old,...patch})),null]){
    const x=fixture(record);
    for(const op of ['inspect','confirm','received'])assert.deepEqual(await x.send(message(op)),{ok:false});
    assert.deepEqual(await x.store.load(),record);
    assert.deepEqual(x.calls,[]);
    assert.deepEqual(x.saved,[]);
  }
  assert.deepEqual(await fixture(old,'0.2.9').send(message()),{ok:false});
});

test('换人和登录中断立即中止排队中的原机核实，重新连接取消后原历史仍在',async()=>{
  const f=fixture();
  await f.run('owner',employee_id);
  const pending=f.send(message('received'));
  f.gate.endSession();
  assert.deepEqual(await pending,{ok:false});
  assert.deepEqual(await f.send(message('confirm')),{ok:false});
  assert.deepEqual(f.saved,[]);
  await f.run('owner',employee_id);
  const signing=f.send(message('confirm'));
  await f.run('owner','someone-else');
  assert.deepEqual(await signing,{ok:false});
  assert.deepEqual(await f.send(message('received')),{ok:false});
  assert.deepEqual((await f.store.load()).bapeJob,job);
  const x=fixture();
  await x.run('owner',employee_id);
  assert.deepEqual(await x.send(message('received')),{ok:true});
  assert.equal(await x.run('bape-setup',{person:'other'}),'switched');
  assert.equal(await x.run('bape-setup',{person:employee_id}),'unregistered');
  const current=await x.run('owner',employee_id);
  assert.equal((await x.run('tick')).state,'empty');
  assert.deepEqual(x.calls,[]);
  const approval=await x.run('connect',current.handle);
  assert.equal((await x.run('cancel',approval.handle)).state,'empty');
  assert.deepEqual((await x.store.load()).bapeHistory,old);
  assert.equal(x.saved.length,3);
});

test('收尾后仅允许原本人新确认的登记接单，重复回读不改变新登记',async()=>{
  const base=fixture();
  assert.deepEqual(await base.send(message('received')),{ok:true});
  const owner=await base.run('owner',employee_id);
  await base.run('connect',owner.handle);
  const pending=await base.store.load();
  const newId='5'.repeat(32),resource_id='6'.repeat(32),resource_generation=1;
  const current={origin,employee_id,resource_id,resource_generation,
    device_bearer:'opsd.'+newId+'.'+'W'.repeat(43),expires_at:new Date(time+60000).toISOString()};
  const status={resource_id,resource_generation,resource_kind:'EMPLOYEE_AGENT',runtime_version:version,
    capabilities:['device.heartbeat','device.status'],state:'READY',revision:1};
  for(const approved of [{...current,employee_id:'other'},current]){
    const f=fixture(pending),requests=[];
    const responses=[approved,status,{...status,revision:2,received_at:new Date(time).toISOString()}];
    const run=connection({store:f.store,enableBape:true,version,now:()=>time,schedule:async()=>{},
      request:async(url,options)=>{
        requests.push({url,options});
        const result=responses.shift();
        return {status:200,url,headers:{get:()=>new Date(time).toISOString()},text:async()=>JSON.stringify(result)};
      }});
    const state=await run('tick');
    const stored=await f.store.load();
    assert.deepEqual(stored.bapeHistory,old);
    assert.equal(JSON.stringify(requests).includes(binding.device_bearer),false);
    assert.equal(requests[0].options.headers.Authorization,undefined);
    assert.equal(JSON.parse(requests[0].options.body).code_verifier,pending.proof);
    if(approved.employee_id!==employee_id){
      assert.equal(state.state,'uncertain');
      assert.equal(stored.mode,'approving');
      assert.equal(requests.length,1);
      continue;
    }
    assert.equal(requests.length,3);
    assert.equal(requests[1].options.headers.Authorization,'Bearer '+current.device_bearer);
    assert.equal(state.state,'connected');
    assert.deepEqual(stored.binding,current);
    assert.equal(await run('bape-setup',{person:employee_id,permission:true,items:[
      {binding_id:newId,resource_id,resource_generation,expires:time+60000}
    ]}),'ready');
    assert.deepEqual(await run('bape-closure',message('received')),{ok:true});
    assert.deepEqual(await f.store.load(),stored);
  }
});

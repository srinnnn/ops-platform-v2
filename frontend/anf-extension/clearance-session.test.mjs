import {test} from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {claimClearance, recoverClearance} from './extension/clearance-session.mjs';

globalThis.crypto ??= webcrypto;
const brand='e4df136a99874a164cf5910e8f8921c9';
const now=()=>Date.parse('2026-12-23T12:00:00Z');
const identity={employee_id:'employee',resource_id:'device',resource_generation:1};
const codes=['KIC_1-1-1-1'];
const members=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(codes[0]))).toString('hex');
const task={state:'FROZEN',task_id:'task',employee_id:'employee',brand_id:brand,channel:'unex2',
  mode:'new',gender:'男',category_date:'2026-12-23',target_category:'1223 新增 ANF 男装',rule_version:'afhco-m48-clearance-v1',
  input_file:{file_id:'file',sha256:'b'.repeat(64)},
  execution_scope:{shop_id:'ANF0S01',resource_id:'device',resource_generation:1},
  preview_sha256:'a'.repeat(64),members_sha256:members,member_count:1,batches:[codes]};
const assignment={protocol_version:'1.1-draft.1',message_type:'EXECUTION_ASSIGNMENT',execution_target:'EMPLOYEE_AGENT',
  source_application:'ops-p3-config',application_id:'p3-anf-hco-clearance-config',task_type:'clearance',
  task_id:'task',payload_ref:'task',brand_id:brand,execution_id:'execution',lease_id:'lease',fencing_token:4,
  issued_at:'2026-12-23T11:59:00Z',expires_at:'2026-12-23T12:30:00Z'};
const claim={assignment,task,resource_id:'runtime',resource_generation:1,execution_revision:2,lease_expires_at:'2026-12-23T12:01:00Z'};
function fixture(response=claim){
  const rows=[],calls=[];
  return {rows,calls,identity,executionId:'execution',expectedTaskId:'task',expectedBrandId:brand,claimKey:'original-key',now,
    journal:{async create(row){assert.equal(rows.length,0);rows.push(row);},async update(row){rows.push(row);}},
    async request(execution,action,body){calls.push({execution,action,body});if(action==='claim'){assert.equal(rows[0].state,'CLAIM_PENDING');return structuredClone(response);}
      return {execution_id:execution,lease_id:'lease',fencing_token:4,revision:body.expected_revision+1,lease_expires_at:'2026-12-23T12:02:00Z'};}};
}

test('claim binds frozen task and renews the same fenced lease',async()=>{
  const f=fixture(), session=await claimClearance(f);
  assert.equal(f.rows[1].state,'CLAIMED');
  await session.renew('renew-1'); session.check();
  assert.deepEqual(f.calls[1].body,{resource_id:'runtime',resource_generation:1,lease_id:'lease',fencing_token:4,expected_revision:2,idempotency_key:'renew-1'});
});
test('wrong employee, device, shop, members or fence never yield a session',async()=>{
  for(const change of [x=>x.task.employee_id='other',x=>x.task.execution_scope.resource_id='other',
    x=>x.task.execution_scope.shop_id='HCO0S01',x=>x.task.batches[0][0]='KIC_2-1-1-1',x=>x.assignment.fencing_token=0,
    x=>x.task.category_date='2026-02-30',x=>x.task.target_category='1223 全部整合 男',
    x=>x.task.rule_version='other',x=>x.task.input_file={file_id:123,sha256:'b'.repeat(64)}]){
    const value=structuredClone(claim);change(value);const f=fixture(value);
    await assert.rejects(claimClearance(f));assert.equal(f.rows.length,1);
  }
});
test('unconfirmed renewal and cancellation permanently stop the session',async()=>{
  const f=fixture(), original=f.request;f.request=async (...args)=>args[1]==='renew'?Promise.reject(Error('offline')):original(...args);
  const session=await claimClearance(f);await assert.rejects(session.renew('renew-1'));
  assert.throws(()=>session.check(),/CLEARANCE_LEASE_UNAVAILABLE/);
  await assert.rejects(session.renew('renew-2'),/CLEARANCE_LEASE_UNAVAILABLE/);
  const other=await claimClearance(fixture());other.stop();assert.throws(()=>other.check(),/CLEARANCE_LEASE_UNAVAILABLE/);
});
test('restart and lost claim response do not invoke a second claim',async()=>{
  const f=fixture();f.request=async()=>{throw Error('response lost');};
  await assert.rejects(claimClearance(f));assert.equal(f.rows[0].state,'CLAIM_PENDING');
  await assert.rejects(claimClearance(f));assert.equal(f.rows.length,1);
});
test('recovery accepts only original committed event and performs read only',async()=>{
  const result={task_id:'task',category_id:'category',member_count:1,bridge_stopped:true};
  const receipt={event_id:'event',receipt_id:'receipt',business_validation_required:false,clearance_result:result};
  let calls=[];
  const request=async (execution,action,body)=>{calls.push({execution,action,body});return {execution_id:execution,task_id:'task',dispatch_state:'EXECUTION_COMPLETED',result_ref:'category',receipt};};
  assert.equal(await recoverClearance({executionId:'execution',taskId:'task',eventId:'event',result,request}),'receipt');
  assert.deepEqual(calls,[{execution:'execution',action:'read',body:{event_id:'event'}}]);
  receipt.clearance_result={...result,member_count:2};
  await assert.rejects(recoverClearance({executionId:'execution',taskId:'task',eventId:'event',result,request}));
});
test('a suspended or clock-rewound worker cannot treat an old lease as live',async()=>{
  let wall=now(), mono=0;
  const f=fixture(); f.now=()=>wall; f.monotonic=()=>mono;
  const session=await claimClearance(f);
  mono=60000;assert.throws(()=>session.check(),/CLEARANCE_LEASE_UNAVAILABLE/);
  const g=fixture();g.now=()=>wall;g.monotonic=()=>mono;
  const other=await claimClearance(g);wall-=1;
  assert.throws(()=>other.check(),/CLEARANCE_LEASE_UNAVAILABLE/);
});
test('final event is persisted before reporting and lost response cannot be resent',async()=>{
  const f=fixture(), original=f.request;
  f.request=async (execution,action,body)=>{
    if(action==='report'){
      assert.equal(f.rows.at(-1).state,'FINAL_REPORT_PENDING');
      assert.equal(body.event.event_id,'final-event');throw Error('response lost');
    }
    return original(execution,action,body);
  };
  const session=await claimClearance(f);
  const result={task_id:'task',category_id:'category',bridge_stopped:true};
  await assert.rejects(session.report({eventId:'final-event',status:'EXECUTION_COMPLETED',resultRef:'category',result}));
  assert.equal(f.rows.at(-1).event_id,'final-event');
  await assert.rejects(session.report({eventId:'final-event',status:'EXECUTION_COMPLETED',resultRef:'category',result}),/CLEARANCE_LEASE_UNAVAILABLE/);
});
test('lease checks fail while renewal is in flight and reject mismatched fence',async()=>{
  const f=fixture(), original=f.request; let release;
  f.request=async (...args)=>args[1]==='renew'?new Promise(resolve=>{release=resolve;}):original(...args);
  const session=await claimClearance(f), pending=session.renew('renew-1');
  assert.throws(()=>session.check(),/CLEARANCE_LEASE_UNAVAILABLE/);
  release({execution_id:'execution',lease_id:'lease',fencing_token:5,revision:3,lease_expires_at:'2026-12-23T12:02:00Z'});
  await assert.rejects(pending);assert.throws(()=>session.check(),/CLEARANCE_LEASE_UNAVAILABLE/);
});
test('a successful renewal arriving after the original deadline or a clock rollback cannot revive a lease',async()=>{
  for(const scenario of ['wall-expired','monotonic-expired','clock-rollback']){
    let wall=now(),mono=0,release;
    const f=fixture(), original=f.request;f.now=()=>wall;f.monotonic=()=>mono;
    f.request=async (...args)=>args[1]==='renew'?new Promise(resolve=>{release=resolve;}):original(...args);
    const session=await claimClearance(f),pending=session.renew('renew-1');
    if(scenario==='wall-expired')wall+=60000;
    if(scenario==='monotonic-expired')mono+=60000;
    if(scenario==='clock-rollback')wall--;
    release({execution_id:'execution',lease_id:'lease',fencing_token:4,revision:3,lease_expires_at:'2026-12-23T12:02:00Z'});
    await assert.rejects(pending);assert.throws(()=>session.check(),/CLEARANCE_LEASE_UNAVAILABLE/);
  }
});
test('a hung renewal is stopped at the original lease deadline',async()=>{
  const response=structuredClone(claim);response.lease_expires_at='2026-12-23T12:00:00.030Z';
  const f=fixture(response), original=f.request;
  f.request=async (...args)=>args[1]==='renew'?new Promise(()=>{}):original(...args);
  const session=await claimClearance(f);
  await assert.rejects(session.renew('renew-1'),/CLEARANCE_LEASE_UNAVAILABLE/);
  assert.throws(()=>session.check(),/CLEARANCE_LEASE_UNAVAILABLE/);
});

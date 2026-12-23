import {test} from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {clearanceTask} from './extension/clearance-task.mjs';
import {clearanceJournal,readClearanceJournal,saveRecoveredReceipt} from './extension/clearance-journal.mjs';
globalThis.crypto ??= webcrypto;

const brand='e4df136a99874a164cf5910e8f8921c9', trigger={brand_id:brand,task_id:'task',execution_id:'execution',allow_claim:true};
const identity={employee_id:'employee',resource_id:'device',resource_generation:1};
const now=()=>Date.parse('2026-12-23T12:00:00Z');
const codes=['KIC_1-1-1-1'];
const digest=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(codes[0]))).toString('hex');
const plan={state:'FROZEN',task_id:'task',employee_id:'employee',brand_id:brand,channel:'unex2',mode:'new',gender:'男',
  category_date:'2026-12-23',target_category:'1223 新增 ANF 男装',rule_version:'afhco-m48-clearance-v1',
  input_file:{file_id:'file',sha256:'b'.repeat(64)},preview_sha256:'a'.repeat(64),members_sha256:digest,
  member_count:1,batches:[codes],execution_scope:{shop_id:'ANF0S01',resource_id:'device',resource_generation:1}};
const assignment={protocol_version:'1.1-draft.1',message_type:'EXECUTION_ASSIGNMENT',execution_target:'EMPLOYEE_AGENT',
  source_application:'ops-p3-config',application_id:'p3-anf-hco-clearance-config',task_type:'clearance',task_id:'task',payload_ref:'task',
  brand_id:brand,execution_id:'execution',lease_id:'lease',fencing_token:1,issued_at:'2026-12-23T11:59:00Z',expires_at:'2026-12-23T12:30:00Z'};
function fixture({lostFinal=false,wrongShop=false}={}) {
  const entries=new Map(), calls=[], writes=[];let revision=2,sequence=0,receipt, category=null,members=[],opens=0;
  const io={async add(key,value){const k=JSON.stringify(key);if(entries.has(k))throw Error('duplicate');entries.set(k,structuredClone(value));},
    async list(prefix){return [...entries].map(([k,v])=>[JSON.parse(k),v]).filter(([k])=>prefix.every((x,i)=>k[i]===x))
      .sort((a,b)=>a[0].at(-1)-b[0].at(-1)).map(([,v])=>v);}};
  const request=async (execution,action,body)=>{
    calls.push(action);
    if(action==='claim')return {assignment,task:plan,resource_id:'runtime',resource_generation:1,execution_revision:revision,
      lease_expires_at:'2026-12-23T12:01:00Z'};
    if(action==='renew')return {execution_id:execution,lease_id:'lease',fencing_token:1,revision:++revision,
      lease_expires_at:'2026-12-23T12:01:00Z'};
    if(action==='read')return {execution_id:execution,task_id:'task',dispatch_state:'EXECUTION_COMPLETED',result_ref:'category',receipt};
    const event=body.event??body;
    const response={event_id:event.event_id,receipt_id:'receipt',execution_revision:++revision,business_validation_required:false};
    if(body.event){receipt={...response,clearance_result:body.clearance_result};if(lostFinal)throw Error('lost response');}
    return response;
  };
  const adapter={
    async observeShop(){return {shop_id:wrongShop?'HCO0S01':'ANF0S01',tab_id:1,document_id:'document'};},
    async category(){return category;},async pendingCategories(){return category?.platform==='待同步'?[{id:'category',channel:'unex2'}]:[];},
    async createCategory(){writes.push('create');return category={id:'category',name:plan.target_category,channel:'unex2',
      path:'首页专属 > 清仓活动 > '+plan.target_category,platform:'待同步'};},
    async syncCategory(){writes.push('sync');category.platform='已同步';},async members(){return {count:members.length,codes:members};},
    async bindBatch(_id,batch){writes.push('bind');members=[...batch];},
    async manualSync(category_id,batch,number){writes.push('manual');return {confirmed:true,category_id,codes:batch,batch:number};},
    async close(){writes.push('close');}
  };
  const step=clearanceTask({openAdapter:async()=>{opens++;return adapter;},journal:scope=>clearanceJournal(scope,io),
    readJournal:scope=>readClearanceJournal(scope,io),saveRecovery:(...args)=>saveRecoveredReceipt(...args,io),newId:()=>`event-${++sequence}`});
  return {step,trigger,identity,request,adapter,signal:new AbortController().signal,now,calls,writes,get opens(){return opens;}};
}
test('no trusted adapter or mismatched shop returns unavailable before claim',async()=>{
  let calls=0;
  const step=clearanceTask({readJournal:async()=>[]});
  assert.deepEqual(await step({trigger,identity,request:async()=>calls++,signal:new AbortController().signal,now}),{state:'unavailable'});
  const f=fixture({wrongShop:true});assert.deepEqual(await f.step(f),{state:'unavailable'});
  assert.deepEqual(f.calls,[]);assert.deepEqual(f.writes,['close']);assert.equal(calls,0);
});
test('lost final receipt reopens only original event without running browser operations again',async()=>{
  const f=fixture({lostFinal:true});
  assert.deepEqual(await f.step(f),{state:'unknown'});
  assert.deepEqual(f.writes,['create','sync','bind','manual','close']);
  assert.equal(f.calls.filter(action=>action==='report').length,4);
  const before=f.calls.length;
  assert.deepEqual(await f.step({...f,trigger:{...f.trigger,allow_claim:false}}),{state:'recovered'});
  assert.deepEqual(f.calls.slice(before),['read']);assert.equal(f.opens,1);
  assert.deepEqual(await f.step(f),{state:'completed'});
  assert.equal(f.opens,1);
});
test('known execution failure sends one unknown event without replaying the operation',async()=>{
  const f=fixture();f.adapter.bindBatch=async()=>{f.writes.push('bind');throw Error('synthetic failure');};
  let unknown=0;
  const request=async(execution,action,body)=>{
    if(action==='report' && body.status==='OUTCOME_UNKNOWN')unknown++;
    return f.request(execution,action,body);
  };
  assert.deepEqual(await f.step({...f,request}),{state:'unknown'});
  assert.equal(unknown,1);assert.deepEqual(f.writes,['create','sync','bind','close']);
  const count=f.calls.length;
  assert.deepEqual(await f.step({...f,request}),{state:'unknown'});assert.equal(f.calls.length,count);
});
test('an execution that is not queued cannot claim or start an adapter',async()=>{
  const f=fixture();
  assert.deepEqual(await f.step({...f,trigger:{...f.trigger,allow_claim:false}}),{state:'unknown'});
  assert.equal(f.opens,0);assert.deepEqual(f.calls,[]);assert.deepEqual(f.writes,[]);
});

test('rollback uses the original device journal and reports the original category',async()=>{
  const original={...plan}, rollback={...assignment,execution_id:'rollback',task_type:'clearance-rollback'};
  const triggerRollback={brand_id:brand,task_id:'task',execution_id:'rollback',allow_claim:true};
  const originalRun=[{state:'RUNNING',task_id:'task',plan:original},
    {state:'CATEGORY_CREATED',task_id:'task',category_id:'category'},
    {state:'RESULT_SAVED',result:{task_id:'task',category_id:'category',member_count:1,sync:'人工确认，非程序验证'}}];
  const originalSession=[{state:'CLAIM_PENDING',execution_id:'original',task_id:'task',brand_id:brand},
    {state:'RECEIPT',execution_id:'original',task_id:'task',event_id:'original-event',receipt_id:'original-receipt'}];
  const logs=new Map(),calls=[],writes=[];let revision=2,number=0,members=[...codes];
  let category={id:'category',name:plan.target_category,channel:'unex2',path:'首页专属 > 清仓活动 > '+plan.target_category,platform:'已同步'};
  const journal=scope=>({async create(row){logs.set(scope.kind,[row]);},async update(row){logs.get(scope.kind).push(row);},
    async start(row){logs.set(scope.kind,[row]);},async write(row){logs.get(scope.kind).push(row);}});
  const request=async (execution,action,body)=>{
    calls.push(action);assert.equal(execution,'rollback');
    if(action==='claim')return {assignment:rollback,task:plan,rollback_of:{execution_id:'original',category_id:'category'},
      resource_id:'runtime',resource_generation:1,execution_revision:revision,lease_expires_at:'2026-12-23T12:01:00Z'};
    if(action==='renew')return {execution_id:execution,lease_id:'lease',fencing_token:1,revision:++revision,lease_expires_at:'2026-12-23T12:01:00Z'};
    const event=body.event??body;
    if(body.event){assert.equal(body.clearance_result.sync,'分类已回滚');assert.equal(body.clearance_result.category_id,'category');}
    return {event_id:event.event_id,receipt_id:'receipt',execution_revision:++revision,business_validation_required:false};
  };
  const adapter={async observeShop(){return {shop_id:'ANF0S01',tab_id:1,document_id:'document'};},
    async category(){return category;},async pendingCategories(){return [];},
    async members(){return {count:members.length,codes:members};},
    async unbindBatch(_id,batch){writes.push('unbind');members=members.filter(code=>!batch.includes(code));},
    async deleteCategory(){writes.push('delete');category=null;},async syncVoid(){assert.fail('nothing remains to void');},async close(){writes.push('close');}};
  const step=clearanceTask({openAdapter:async()=>adapter,journal,readJournal:async scope=>scope.execution_id==='original'
    ? (scope.kind==='run'?originalRun:originalSession) : [],newId:()=>`event-${++number}`});
  assert.deepEqual(await step({trigger:triggerRollback,identity,request,signal:new AbortController().signal,now}),{state:'completed'});
  assert.deepEqual(writes,['unbind','delete','close']);
  assert.equal(logs.get('rollback').at(-1).state,'RESULT_SAVED');
  assert.equal(logs.get('session').at(-1).state,'RECEIPT');
});

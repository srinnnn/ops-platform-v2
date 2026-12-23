import {test} from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {executeClearance,rollbackClearance} from './extension/clearance-runner.mjs';
globalThis.crypto ??= webcrypto;
const hash=async codes=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode([...codes].sort().join('\n')))).toString('hex');
async function fixture(mode='new',size=2,brandName='ANF') {
  const codes=Array.from({length:size},(_,i)=>`KIC_${i+1}-1-1-1`), brand=brandName==='ANF'?'e4df136a99874a164cf5910e8f8921c9':'ac21743329a6a4f80f7be4438c19c5ef';
  const plan={state:'FROZEN',task_id:'task',employee_id:'employee',brand_id:brand,channel:brandName==='ANF'?'unex2':'hco',mode,gender:'男',
    category_date:'2026-12-23',target_category:mode==='new'?`1223 新增 ${brandName} 男装`:'1223 全部整合 男',
    rule_version:'afhco-m48-clearance-v1',execution_scope:{shop_id:brandName==='ANF'?'ANF0S01':'HCO0S01',resource_id:'device',resource_generation:1},
    preview_sha256:'a'.repeat(64),members_sha256:await hash(codes),member_count:size,
    batches:[codes.slice(0,2000),...(size>2000?[codes.slice(2000)]:[])]};
  if(mode==='merge')plan.source_categories=[{id:'source',name:'1201 新增 男',member_count:1,members_sha256:await hash([codes[0]])}];
  else plan.input_file={file_id:'file',sha256:'b'.repeat(64)};
  let category=null,members=[],stopped=false,sequence=0,observedShop=plan.execution_scope.shop_id;
  const writes=[],rows=[];
  const session={frozenTask:()=>structuredClone(plan),check(){if(stopped)throw Error('lease');},
    async renew(){this.check();},stop(){stopped=true;}};
  const operations={
    async observeShop(){return {shop_id:observedShop,tab_id:1,document_id:'document'};},
    async category(){return category && {...category};},
    async pendingCategories(){return category?.platform==='待同步'?[{id:category.id,channel:plan.channel}]:[];},
    async createCategory(){writes.push('create');return category={id:'category',name:plan.target_category,channel:plan.channel,
      path:'首页专属 > 清仓活动 > '+plan.target_category,platform:'待同步'};},
    async syncCategory(){writes.push('sync');category.platform='已同步';},
    async members(){return {count:members.length,codes:[...members]};},
    async bindBatch(_id,batch){writes.push('bind');members.push(...batch);},
    async manualSync(category_id,batch,number){writes.push('manual');return {confirmed:true,category_id,batch:number,codes:batch};},
    async sources(){return {channel:plan.channel,gender:plan.gender,sources:plan.source_categories.map(x=>({id:x.id,name:x.name,count:x.member_count,members_sha256:x.members_sha256}))};}
  };
  const journal={async start(row){if(rows.length)throw Error('existing task');rows.push(row);},async write(row){rows.push(row);}};
  return {plan,writes,rows,session,operations,journal,newId:()=>`renew-${++sequence}`,
    switchShop:()=>{observedShop='HCO0S01';}, addForeign:()=>members.push('KIC_9999-1-1-1')};
}

test('both brands and all three modes use exact batches, verified members and human attestations',async()=>{
  for(const brand of ['ANF','HCO']) for(const mode of ['new','merge','rebuild']){
    const f=await fixture(mode,2001,brand), result=await executeClearance(f);
    assert.equal(result.member_count,2001);assert.equal(result.sync,'人工确认，非程序验证');
    assert.deepEqual(f.writes,['create','sync','bind','bind','manual','manual']);
    assert.equal(f.rows.filter(x=>x.state==='MANUAL_ATTESTED').length,2);
    assert.deepEqual(f.rows.find(x=>x.operation==='bind' && x.batch===2)?.codes,f.plan.batches[1]);
    assert.deepEqual(f.rows[0].plan,f.plan);
  }
});
test('source changes or an existing category prevent all writes',async()=>{
  const f=await fixture('merge');f.operations.sources=async()=>({channel:'unex2',gender:'男',sources:[]});
  await assert.rejects(executeClearance(f));assert.deepEqual(f.writes,[]);assert.equal(f.rows.at(-1).state,'OUTCOME_UNKNOWN');
  const g=await fixture();g.operations.category=async()=>({id:'foreign'});
  await assert.rejects(executeClearance(g));assert.deepEqual(g.writes,[]);
});
test('switching shops after creation stops without binding',async()=>{
  const f=await fixture(),create=f.operations.createCategory;
  f.operations.createCategory=async (...args)=>{const result=await create(...args);f.switchShop();return result;};
  await assert.rejects(executeClearance(f));assert.deepEqual(f.writes,['create']);
  assert.equal(f.rows.at(-1).state,'OUTCOME_UNKNOWN');
  await assert.rejects(executeClearance(f));assert.deepEqual(f.writes,['create']);
});
test('unconfirmed manual sync or foreign target member cannot become success',async()=>{
  const f=await fixture();f.operations.manualSync=async()=>({confirmed:false});
  await assert.rejects(executeClearance(f));assert.equal(f.rows.at(-1).state,'OUTCOME_UNKNOWN');
  const g=await fixture(), bind=g.operations.bindBatch;
  g.operations.bindBatch=async (...args)=>{await bind(...args);g.addForeign();};
  await assert.rejects(executeClearance(g));assert.deepEqual(g.writes,['create','sync','bind']);
});
test('long manual confirmation renews the lease and verifies the shop while waiting',async()=>{
  const f=await fixture();let waiting=false,renewals=0,shopChecks=0;
  const renew=f.session.renew.bind(f.session),observe=f.operations.observeShop;
  f.session.renew=async(...args)=>{if(waiting)renewals++;return renew(...args);};
  f.operations.observeShop=async()=>{if(waiting)shopChecks++;return observe();};
  f.operations.manualSync=async(category_id,batch,number)=>{
    waiting=true;await new Promise(resolve=>setTimeout(resolve,45));waiting=false;
    return {confirmed:true,category_id,batch:number,codes:batch};
  };
  assert.equal((await executeClearance({...f,heartbeatMaxMs:5})).sync,'人工确认，非程序验证');
  assert.ok(renewals>=2);assert.equal(shopChecks,renewals);
});
test('long merge-source read maintains the original lease without issuing writes early',async()=>{
  const f=await fixture('merge');let reading=false,renewals=0;
  const renew=f.session.renew.bind(f.session),sources=f.operations.sources;
  f.session.renew=async(...args)=>{if(reading)renewals++;return renew(...args);};
  f.operations.sources=async(...args)=>{
    reading=true;await new Promise(resolve=>setTimeout(resolve,35));
    assert.deepEqual(f.writes,[]);reading=false;return sources(...args);
  };
  await executeClearance({...f,heartbeatMaxMs:5});
  assert.ok(renewals>=2);
});
test('revocation while manual dialog is open aborts it and rejects a late confirmation',async()=>{
  const f=await fixture();let waiting=false,aborted=false;
  const renew=f.session.renew.bind(f.session);
  f.session.renew=async(...args)=>{if(waiting)throw Error('permission revoked');return renew(...args);};
  f.operations.manualSync=async(_id,_batch,_number,_plan,signal)=>{
    waiting=true;signal.addEventListener('abort',()=>{aborted=true;},{once:true});
    await new Promise(resolve=>setTimeout(resolve,50));
    return {confirmed:true,category_id:'category',batch:1,codes:f.plan.batches[0]};
  };
  await assert.rejects(executeClearance({...f,heartbeatMaxMs:5}),/permission revoked/);
  assert.equal(aborted,true);assert.equal(f.rows.at(-1).state,'OUTCOME_UNKNOWN');
  assert.equal(f.rows.some(row=>row.state==='RESULT_SAVED'),false);
  await new Promise(resolve=>setTimeout(resolve,60));
  assert.equal(f.rows.some(row=>row.state==='RESULT_SAVED'),false);
});
test('account change while a heartbeat response is stuck stops without accepting the result',async()=>{
  const f=await fixture(), controller=new AbortController();let waiting=false;
  const renew=f.session.renew.bind(f.session);
  f.session.renew=async(...args)=>waiting?new Promise(()=>{}):renew(...args);
  f.operations.manualSync=async(_id,batch,number)=>{
    waiting=true;await new Promise(resolve=>setTimeout(resolve,20));
    return {confirmed:true,category_id:'category',batch:number,codes:batch};
  };
  const task=executeClearance({...f,heartbeatMaxMs:5,signal:controller.signal});
  setTimeout(()=>controller.abort(),35);
  await assert.rejects(Promise.race([task,new Promise((_,reject)=>setTimeout(()=>reject(Error('timeout')),500))]),/CLEARANCE_INTERRUPTED|CLEARANCE_LEASE_UNAVAILABLE/);
  assert.equal(f.rows.at(-1).state,'OUTCOME_UNKNOWN');
  assert.equal(f.rows.some(row=>row.state==='RESULT_SAVED'),false);
});
test('original lease deadline aborts an operation when renewal hangs',async()=>{
  const f=await fixture();let waiting=false,aborted=false;
  const renew=f.session.renew.bind(f.session);
  f.session.remaining=()=>45;
  f.session.renew=async(...args)=>waiting?new Promise(()=>{}):renew(...args);
  f.operations.manualSync=async(_id,_batch,_number,_plan,signal)=>{
    waiting=true;signal.addEventListener('abort',()=>{aborted=true;},{once:true});
    await new Promise(resolve=>setTimeout(resolve,120));return {confirmed:true};
  };
  const begin=performance.now();
  await assert.rejects(executeClearance({...f,heartbeatMaxMs:10}),/CLEARANCE_LEASE_UNAVAILABLE/);
  assert.equal(aborted,true);assert.ok(performance.now()-begin<115);
  assert.equal(f.rows.at(-1).state,'OUTCOME_UNKNOWN');
});
test('rollback removes only original task members and verifies deletion',async()=>{
  const f=await fixture('new',2001), originalPlan=structuredClone(f.plan);
  f.plan.rollback_of={execution_id:'original',category_id:'category'};
  let codes=originalPlan.batches.flat(), category={id:'category',name:originalPlan.target_category,channel:'unex2',
    path:'首页专属 > 清仓活动 > '+originalPlan.target_category,platform:'已同步'}, pending=[];
  f.operations.category=async()=>category;f.operations.pendingCategories=async()=>pending;
  f.operations.members=async()=>({count:codes.length,codes:[...codes]});
  f.operations.unbindBatch=async(_id,batch)=>{f.writes.push('unbind');codes=codes.filter(code=>!batch.includes(code));};
  f.operations.deleteCategory=async()=>{f.writes.push('delete');category={...category,state:'待作废'};pending=[{id:'category',channel:'unex2'}];};
  f.operations.syncVoid=async()=>{f.writes.push('void');category=null;pending=[];};
  const runRows=[{state:'RUNNING',plan:originalPlan},{state:'CATEGORY_CREATED',task_id:'task',category_id:'category'},
    {state:'RESULT_SAVED',result:{task_id:'task',category_id:'category',member_count:2001,sync:'人工确认，非程序验证'}}];
  const sessionRows=[{state:'CLAIM_PENDING',execution_id:'original',task_id:'task',brand_id:originalPlan.brand_id},
    {state:'RECEIPT',execution_id:'original',task_id:'task',event_id:'event',receipt_id:'receipt'}];
  const result=await rollbackClearance({...f,runRows,sessionRows});
  assert.equal(result.sync,'分类已回滚');assert.deepEqual(f.writes,['unbind','unbind','delete','void']);
  const bad=await fixture('new',2);bad.plan.rollback_of={execution_id:'original',category_id:'category'};
  await assert.rejects(rollbackClearance({...bad,runRows,sessionRows}));assert.deepEqual(bad.writes,[]);
});
test('rollback rejects missing original receipt and foreign members before any mutation',async()=>{
  for(const fault of ['missing-receipt','foreign-member','pending-category','wrong-path']){
    const f=await fixture(),originalPlan=structuredClone(f.plan);
    f.plan.rollback_of={execution_id:'original',category_id:'category'};
    f.operations.category=async()=>({id:'category',name:originalPlan.target_category,channel:'unex2',platform:'已同步',
      path:fault==='wrong-path'?'other':'首页专属 > 清仓活动 > '+originalPlan.target_category});
    f.operations.pendingCategories=async()=>fault==='pending-category'?[{id:'foreign'}]:[];
    f.operations.members=async()=>({count:2,codes:fault==='foreign-member'?['KIC_1-1-1-1','KIC_9-1-1-1']:originalPlan.batches.flat()});
    f.operations.unbindBatch=async()=>f.writes.push('unbind');f.operations.deleteCategory=async()=>f.writes.push('delete');
    f.operations.syncVoid=async()=>f.writes.push('void');
    const runRows=[{state:'RUNNING',plan:originalPlan},{state:'CATEGORY_CREATED',task_id:'task',category_id:'category'},
      {state:'RESULT_SAVED',result:{task_id:'task',category_id:'category',member_count:2,sync:'人工确认，非程序验证'}}];
    const sessionRows=[{state:'CLAIM_PENDING',execution_id:'original',task_id:'task',brand_id:originalPlan.brand_id},
      ...(fault==='missing-receipt'?[]:[{state:'RECEIPT',execution_id:'original',task_id:'task',event_id:'event',receipt_id:'receipt'}])];
    await assert.rejects(rollbackClearance({...f,runRows,sessionRows}));assert.deepEqual(f.writes,[],fault);
  }
});

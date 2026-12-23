// Candidate orchestration for one frozen P3 execution. The browser adapter,
// trusted shop observation, durable journal and user confirmation are supplied
// separately; this module alone cannot access or modify Pioneer.
import {verifyFrozenPlan,verifyMergeSources,verifyTargetMembers} from './clearance-plan.mjs';

const id=value=>typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
const fail=()=>{throw Error('CLEARANCE_READBACK_REQUIRED');};
function exactMembers(observed, expected) {
  const codes=observed?.codes;
  if (!Array.isArray(codes) || observed.count!==expected.length || codes.length!==expected.length ||
      new Set(codes).size!==codes.length || new Set(expected).size!==expected.length) fail();
  const left=[...codes].sort(),right=[...expected].sort();
  if (left.some((code,i)=>code!==right[i])) fail();
}
const canonical=value=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':
  value && typeof value==='object'?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}':JSON.stringify(value);

// Both the original local operation journal and the server-confirmed receipt
// must refer to the same frozen plan and exact category before rollback.
export function verifyRollbackOwnership(plan, original, runRows, sessionRows) {
  if (!original || !id(original.execution_id) || !id(original.category_id) || !Array.isArray(runRows) ||
      !Array.isArray(sessionRows) || runRows[0]?.state!=='RUNNING') fail();
  const originalPlan=runRows[0].plan, current={...plan};delete current.rollback_of;
  if (!originalPlan || canonical(originalPlan)!==canonical(current)) fail();
  const created=runRows.filter(row=>row.state==='CATEGORY_CREATED');
  const results=runRows.filter(row=>row.state==='RESULT_SAVED');
  const result=results[0]?.result, receipt=sessionRows.at(-1);
  if(created.length!==1 || created[0].task_id!==plan.task_id || created[0].category_id!==original.category_id ||
      results.length!==1 || runRows.at(-1)!==results[0] || result?.task_id!==plan.task_id ||
      result.category_id!==original.category_id || result.member_count!==plan.member_count || result.sync!=='人工确认，非程序验证' ||
      sessionRows[0]?.state!=='CLAIM_PENDING' || sessionRows[0].execution_id!==original.execution_id ||
      sessionRows[0].task_id!==plan.task_id || sessionRows[0].brand_id!==plan.brand_id ||
      receipt?.state!=='RECEIPT' || receipt.execution_id!==original.execution_id || receipt.task_id!==plan.task_id ||
      !id(receipt.event_id) || !id(receipt.receipt_id)) fail();
  return original.category_id;
}

function guardedOperations({plan,operations,session,journal,newId,signal,heartbeatMaxMs}) {
  let reference;
  const observe=async()=>{
    const current=await operations.observeShop();
    if (!current || current.shop_id!==plan.execution_scope.shop_id || !id(current.document_id) ||
        !Number.isSafeInteger(current.tab_id) || current.tab_id<0) fail();
    if (reference && (reference.document_id!==current.document_id || reference.tab_id!==current.tab_id)) fail();
    reference??={document_id:current.document_id,tab_id:current.tab_id};
  };
  const guard=async()=>{
    signal?.throwIfAborted();
    session.check();
    await session.renew(newId());
    signal?.throwIfAborted();
    await observe();
    session.check();
  };
  // Keep the original lease alive while a browser action or manual dialog is
  // pending. An abort or failed renewal stops the adapter and never accepts a
  // late result. A network request already sent cannot be recalled.
  const duringOperation=async fn=>{
    const controller=new AbortController();
    let timer,deadlineTimer,renewal=Promise.resolve(),finished=false,failure;
    let failWait;
    const failed=new Promise(resolve=>{failWait=resolve;});
    const stop=error=>{
      if(failure)return;
      failure=error instanceof Error?error:Error('CLEARANCE_INTERRUPTED');
      session.stop();controller.abort();failWait({error:failure});
    };
    const aborted=()=>stop(Error('CLEARANCE_INTERRUPTED'));
    if(signal?.aborted)aborted();else signal?.addEventListener('abort',aborted,{once:true});
    // Do not wait for a pending renewal's network timeout: the existing lease
    // remains authoritative until Core confirms a later expiry.
    const deadline=remaining=>{
      clearTimeout(deadlineTimer);
      deadlineTimer=setTimeout(()=>stop(Error('CLEARANCE_LEASE_UNAVAILABLE')),Math.max(0,Math.floor(remaining)));
    };
    const schedule=()=>{
      if(finished || failure)return;
      let remaining;
      try {remaining=typeof session.remaining==='function'?session.remaining():heartbeatMaxMs*3;}
      catch(error){stop(error);return;}
      deadline(remaining);
      timer=setTimeout(()=>{
        renewal=(async()=>{
          try {await session.renew(newId());await observe();session.check();schedule();}
          catch(error){stop(error);}
        })();
      },Math.max(1,Math.min(heartbeatMaxMs,Math.floor(remaining/3))));
    };
    schedule();
    // Pause the heartbeat while the adapter rechecks immediately before its
    // mutation. A previous heartbeat must finish before another renew starts.
    const beforeSubmit=async()=>{
      clearTimeout(timer);
      await Promise.race([renewal,failed]);
      clearTimeout(timer);
      if(failure)throw failure;
      controller.signal.throwIfAborted();
      await guard();
      controller.signal.throwIfAborted();
      schedule();
    };
    const action=Promise.resolve().then(()=>{controller.signal.throwIfAborted();return fn(controller.signal,beforeSubmit);})
      .then(value=>({value}),error=>({error}));
    const outcome=await Promise.race([action,failed]);
    finished=true;clearTimeout(timer);
    await Promise.race([renewal,failed]);
    clearTimeout(deadlineTimer);
    signal?.removeEventListener('abort',aborted);
    if(failure || outcome.error)throw failure ?? outcome.error;
    return outcome.value;
  };
  const operation=async(name,details,fn)=>{
    await guard();
    await journal.write({state:'INTENT',operation:name,task_id:plan.task_id,...details});
    await guard();
    const result=await duringOperation(fn);
    await guard();
    return result;
  };
  const readOperation=async fn=>{
    await guard();
    const result=await duringOperation(fn);
    await guard();
    return result;
  };
  return {guard,operation,readOperation};
}

// A failed or interrupted operation stays UNKNOWN. No existing journal is
// resumed here: uncertain writes require original-task readback and review.
export async function executeClearance({session, operations, journal, newId, signal, heartbeatMaxMs=10000}) {
  if (!session || typeof session.frozenTask!=='function' || typeof session.renew!=='function' ||
      typeof session.check!=='function' || typeof session.stop!=='function' ||
      typeof journal?.start!=='function' || typeof journal?.write!=='function' || typeof newId!=='function' ||
      !Number.isFinite(heartbeatMaxMs) || heartbeatMaxMs<1) fail();
  const plan=await verifyFrozenPlan(session.frozenTask());
  // Rollback needs the original task's verified ownership journal and a
  // distinct deletion/void flow. Never treat it as a fresh creation.
  if (plan.rollback_of!==undefined) fail();
  const required=['observeShop','category','pendingCategories','createCategory','syncCategory','members','bindBatch','manualSync'];
  if (!operations || required.some(name=>typeof operations[name]!=='function') ||
      plan.mode==='merge' && typeof operations.sources!=='function') fail();
  const {operation,readOperation}=guardedOperations({plan,operations,session,journal,newId,signal,heartbeatMaxMs});
  await journal.start({state:'RUNNING',task_id:plan.task_id,plan:structuredClone(plan)});
  try {
    if (plan.mode==='merge') {
      const sources=await readOperation(operationSignal=>operations.sources(plan,operationSignal));
      verifyMergeSources(plan,sources);
    }
    if (await readOperation(operationSignal=>operations.category(plan.target_category,operationSignal))!==null) fail();
    const pending=await readOperation(operationSignal=>operations.pendingCategories(operationSignal));
    if (!Array.isArray(pending) || pending.length!==0) fail();
    const category=await operation('create',{channel:plan.channel,target_category:plan.target_category},(s,check)=>operations.createCategory(plan,s,check));
    if (!id(category?.id) || category.name!==plan.target_category || category.channel!==plan.channel ||
        category.path!=='首页专属 > 清仓活动 > '+plan.target_category || category.platform!=='待同步') fail();
    await journal.write({state:'CATEGORY_CREATED',task_id:plan.task_id,category_id:category.id});
    const toSync=await readOperation(operationSignal=>operations.pendingCategories(operationSignal));
    if (!Array.isArray(toSync) || toSync.length!==1 || toSync[0]?.id!==category.id ||
        toSync[0]?.channel!==plan.channel) fail();
    await operation('category-sync',{category_id:category.id},(s,check)=>operations.syncCategory(category,plan,s,check));
    const synced=await readOperation(operationSignal=>operations.category(plan.target_category,operationSignal));
    if (synced?.id!==category.id || synced?.name!==plan.target_category || synced?.channel!==plan.channel ||
        synced?.path!==category.path || synced?.platform!=='已同步') fail();
    exactMembers(await readOperation(operationSignal=>operations.members(category.id,operationSignal)),[]);
    const committed=[];
    for (let i=0;i<plan.batches.length;i++) {
      const batch=plan.batches[i];
      await operation('bind',{category_id:category.id,batch:i+1,codes:[...batch]},(s,check)=>operations.bindBatch(category.id,[...batch],plan,s,check));
      committed.push(...batch);
      exactMembers(await readOperation(operationSignal=>operations.members(category.id,operationSignal)),committed);
      await journal.write({state:'BATCH_VERIFIED',task_id:plan.task_id,category_id:category.id,batch:i+1,count:committed.length});
    }
    for (let i=0;i<plan.batches.length;i++) {
      // The adapter opens/prepares the original dialog. The human performs
      // the final confirmation; absence or mismatch is never reported as success.
      const batch=plan.batches[i];
      const confirmation=await operation('manual-sync',{category_id:category.id,batch:i+1,codes:[...batch]},
        (s,check)=>operations.manualSync(category.id,[...batch],i+1,plan,s,check));
      if (confirmation?.confirmed!==true || confirmation.category_id!==category.id || confirmation.batch!==i+1 ||
          !Array.isArray(confirmation.codes) || confirmation.codes.length!==batch.length ||
          confirmation.codes.some((code,n)=>code!==batch[n])) fail();
      await journal.write({state:'MANUAL_ATTESTED',task_id:plan.task_id,category_id:category.id,batch:i+1});
    }
    await verifyTargetMembers(plan,await readOperation(operationSignal=>operations.members(category.id,operationSignal)));
    const result={task_id:plan.task_id,category_id:category.id,member_count:plan.member_count,
      sync:'人工确认，非程序验证'};
    await journal.write({state:'RESULT_SAVED',result});
    return result;
  } catch (error) {
    session.stop();
    await journal.write({state:'OUTCOME_UNKNOWN',task_id:plan.task_id}).catch(()=>{});
    throw error;
  }
}

// Candidate only: the production adapter is deliberately absent. Any
// uncertain mutation stops; this routine never resumes a partial rollback.
export async function rollbackClearance({session,operations,journal,newId,signal,runRows,sessionRows,heartbeatMaxMs=10000}) {
  if(!session || typeof session.frozenTask!=='function' || typeof session.renew!=='function' ||
      typeof session.check!=='function' || typeof session.stop!=='function' || typeof journal?.start!=='function' ||
      typeof journal?.write!=='function' || typeof newId!=='function' || !Number.isFinite(heartbeatMaxMs) || heartbeatMaxMs<1) fail();
  const plan=await verifyFrozenPlan(session.frozenTask()), original=plan.rollback_of;
  const categoryId=verifyRollbackOwnership(plan,original,runRows,sessionRows);
  const required=['observeShop','category','pendingCategories','members','unbindBatch','deleteCategory','syncVoid'];
  if(!operations || required.some(name=>typeof operations[name]!=='function'))fail();
  const {operation,readOperation}=guardedOperations({plan,operations,session,journal,newId,signal,heartbeatMaxMs});
  await journal.start({state:'RUNNING',task_id:plan.task_id,original_execution_id:original.execution_id,category_id:categoryId});
  try {
    const target=await readOperation(sig=>operations.category(plan.target_category,sig));
    if(target?.id!==categoryId || target.name!==plan.target_category || target.channel!==plan.channel ||
       target.path!=='首页专属 > 清仓活动 > '+plan.target_category || target.platform!=='已同步')fail();
    const pending=await readOperation(sig=>operations.pendingCategories(sig));
    if(!Array.isArray(pending) || pending.length!==0)fail();
    const remaining=plan.batches.flat();
    exactMembers(await readOperation(sig=>operations.members(categoryId,sig)),remaining);
    for(let i=0;i<plan.batches.length;i++){
      const batch=plan.batches[i];
      await operation('unbind',{category_id:categoryId,batch:i+1,codes:[...batch]},(s,check)=>operations.unbindBatch(categoryId,[...batch],plan,s,check));
      remaining.splice(0,batch.length);
      exactMembers(await readOperation(sig=>operations.members(categoryId,sig)),remaining);
    }
    await operation('delete',{category_id:categoryId},(s,check)=>operations.deleteCategory(categoryId,plan,s,check));
    const after=await readOperation(sig=>operations.category(plan.target_category,sig));
    if(after!==null){
      if(after.id!==categoryId || after.name!==plan.target_category || after.channel!==plan.channel ||
         after.path!=='首页专属 > 清仓活动 > '+plan.target_category || after.state!=='待作废')fail();
      const voidPending=await readOperation(sig=>operations.pendingCategories(sig));
      if(!Array.isArray(voidPending) || voidPending.length!==1 || voidPending[0]?.id!==categoryId ||
         voidPending[0]?.channel!==plan.channel)fail();
      await operation('sync-void',{category_id:categoryId},(s,check)=>operations.syncVoid(categoryId,plan,s,check));
    }
    if(await readOperation(sig=>operations.category(plan.target_category,sig))!==null)fail();
    const finalPending=await readOperation(sig=>operations.pendingCategories(sig));
    if(!Array.isArray(finalPending) || finalPending.length!==0)fail();
    const result={task_id:plan.task_id,category_id:categoryId,member_count:plan.member_count,sync:'分类已回滚'};
    await journal.write({state:'RESULT_SAVED',result});return result;
  } catch(error) {
    session.stop();await journal.write({state:'OUTCOME_UNKNOWN',task_id:plan.task_id}).catch(()=>{});throw error;
  }
}

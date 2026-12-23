import {claimClearance,recoverClearance} from './clearance-session.mjs';
import {executeClearance,rollbackClearance} from './clearance-runner.mjs';
import {clearanceJournal,readClearanceJournal,saveRecoveredReceipt} from './clearance-journal.mjs';

// The real adapter must establish a trustworthy Pioneer shop and document
// before any claim. Until one is provided, the worker returns unavailable.
export function clearanceTask({openAdapter, journal=clearanceJournal, readJournal=readClearanceJournal,
  saveRecovery=saveRecoveredReceipt, newId=()=>crypto.randomUUID()}={}) {
  return async ({trigger,identity,request,signal,now})=>{
    const base={employee_id:identity.employee_id,device_id:identity.resource_id,
      device_generation:identity.resource_generation,execution_id:trigger.execution_id};
    const sessionScope={...base,kind:'session'}, runScope={...base,kind:'run'};
    signal.throwIfAborted();
    const rows=await readJournal(sessionScope);
    signal.throwIfAborted();
    const previous=rows.at(-1);
    if (rows.length && (rows[0]?.state!=='CLAIM_PENDING' || rows[0].task_id!==trigger.task_id ||
        rows[0].brand_id!==trigger.brand_id || rows[0].execution_id!==trigger.execution_id)) return {state:'unknown'};
    if (previous?.state==='FINAL_REPORT_PENDING') {
      if (previous.execution_id!==trigger.execution_id || previous.task_id!==trigger.task_id) return {state:'unknown'};
      const receipt=await recoverClearance({executionId:trigger.execution_id,taskId:trigger.task_id,
        eventId:previous.event_id,result:previous.result,request});
      signal.throwIfAborted();
      await saveRecovery(sessionScope,previous.event_id,receipt);
      return {state:'recovered'};
    }
    if (rows.length) return {state:previous?.state==='RECEIPT' && previous.task_id===trigger.task_id?'completed':'unknown'};
    if (trigger.allow_claim!==true) return {state:'unknown'};
    if (typeof openAdapter!=='function') return {state:'unavailable'};
    const adapter=await openAdapter({trigger,signal});
    if (!adapter || typeof adapter.observeShop!=='function' || typeof adapter.close!=='function') return {state:'unavailable'};
    let session,closed=false;
    try {
      const expected=trigger.brand_id==='e4df136a99874a164cf5910e8f8921c9'?'ANF0S01':
        trigger.brand_id==='ac21743329a6a4f80f7be4438c19c5ef'?'HCO0S01':null;
      const shop=await adapter.observeShop();
      signal.throwIfAborted();
      if (!expected || shop?.shop_id!==expected || !Number.isSafeInteger(shop.tab_id) || shop.tab_id<0 ||
          typeof shop.document_id!=='string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(shop.document_id))
        return {state:'unavailable'};
      session=await claimClearance({identity,executionId:trigger.execution_id,expectedTaskId:trigger.task_id,
        expectedBrandId:trigger.brand_id,claimKey:newId(),request,journal:journal(sessionScope),now});
      signal.throwIfAborted();
      const task=session.frozenTask();
      await session.report({eventId:newId(),status:'RUNNING'});
      const operations={};
      for (const name of ['observeShop','category','pendingCategories','createCategory','syncCategory','members','bindBatch','manualSync','sources',
        'unbindBatch','deleteCategory','syncVoid']) {
        if (typeof adapter[name]!=='function') continue;
        operations[name]=async(...args)=>{
          signal.throwIfAborted();
          const value=await adapter[name](...args);
          signal.throwIfAborted();
          if (name==='observeShop' && (value?.shop_id!==shop.shop_id || value?.tab_id!==shop.tab_id ||
              value?.document_id!==shop.document_id)) throw Error('CLEARANCE_DOCUMENT_CHANGED');
          return value;
        };
      }
      let result;
      if (task.rollback_of!==undefined) {
        const originalBase={...base,execution_id:task.rollback_of.execution_id};
        const [runRows,sessionRows]=await Promise.all([
          readJournal({...originalBase,kind:'run'}),readJournal({...originalBase,kind:'session'})]);
        signal.throwIfAborted();
        result=await rollbackClearance({session,operations,journal:journal({...base,kind:'rollback'}),
          newId,signal,runRows,sessionRows});
      } else result=await executeClearance({session,operations,journal:journal(runScope),newId,signal});
      signal.throwIfAborted();
      await adapter.close();closed=true;
      signal.throwIfAborted();
      await session.report({eventId:newId(),status:'UPLOAD_PENDING',resultRef:result.category_id});
      await session.report({eventId:newId(),status:'VALIDATING',resultRef:result.category_id});
      const proof={...result,preview_sha256:task.preview_sha256,members_sha256:task.members_sha256,
        batch_count:task.batches.length,bridge_stopped:true};
      await session.report({eventId:newId(),status:'EXECUTION_COMPLETED',resultRef:result.category_id,result:proof});
      return {state:'completed'};
    } catch {
      session?.stop();
      // Best effort only. The session refuses this if a prior report or
      // renewal is still uncertain; no browser action is retried.
      if(session && !signal.aborted) await session.markUnknown(newId());
      return {state:'unknown'};
    } finally {
      if (!closed) await Promise.resolve().then(()=>adapter.close()).catch(()=>{});
    }
  };
}

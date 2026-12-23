// Durable append-only journal candidate for the extension's service worker.
// Product contents are encrypted using the same non-extractable-key mechanism
// as the workstation vault. IDs are only used as IndexedDB keys.
import {seal, unseal} from './vault.mjs';

const id=value=>typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
function prefixOf(scope) {
  if (!scope || !id(scope.employee_id) || !id(scope.device_id) || !id(scope.execution_id) ||
      !Number.isSafeInteger(scope.device_generation) || scope.device_generation<1 ||
      !['session','run','rollback','source'].includes(scope.kind)) throw Error('CLEARANCE_JOURNAL_SCOPE_INVALID');
  return [scope.employee_id,scope.device_id,scope.device_generation,scope.execution_id,scope.kind];
}

async function database() {
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open('workstation-clearance-journal',1);
    let finished=false;
    request.onupgradeneeded=()=>request.result.createObjectStore('entries');
    request.onerror=()=>{finished=true;reject(request.error ?? Error('CLEARANCE_JOURNAL_UNAVAILABLE'));};
    request.onblocked=()=>{finished=true;reject(Error('CLEARANCE_JOURNAL_BLOCKED'));};
    request.onsuccess=()=>{if(finished)request.result.close();else {finished=true;resolve(request.result);}};
  });
}
async function transact(mode, start) {
  const db=await database();
  return new Promise((resolve,reject)=>{
    try {
      const tx=db.transaction('entries',mode,{durability:'strict'}), request=start(tx.objectStore('entries'));
      tx.oncomplete=()=>{db.close();resolve(request.result);};
      tx.onabort=()=>{db.close();reject(tx.error ?? Error('CLEARANCE_JOURNAL_ABORTED'));};
      tx.onerror=()=>{}; // The transaction's abort carries the final result.
    } catch(error) {db.close();reject(error);}
  });
}
const indexedIO={
  add:(key,value)=>transact('readwrite',store=>store.add(value,key)),
  list:prefix=>transact('readonly',store=>store.getAll(IDBKeyRange.bound([...prefix,0],[...prefix,Number.MAX_SAFE_INTEGER])))
};

// create/start must be atomic add, so a restarted or concurrent worker cannot
// silently start the same execution again. A failure permanently stops writes
// on this instance; unknown results must be read back rather than replayed.
export function clearanceJournal(scope, io=indexedIO) {
  const prefix=prefixOf(scope);
  if (!io || typeof io.add!=='function' || typeof io.list!=='function') throw Error('CLEARANCE_JOURNAL_UNAVAILABLE');
  let next=0, started=false, failed=false, queue=Promise.resolve();
  const append=(entry,first)=>{
    const run=queue.then(async()=>{
      if (failed || first===started || !entry || typeof entry!=='object' || Array.isArray(entry) ||
          typeof entry.state!=='string' || !entry.state) throw Error('CLEARANCE_JOURNAL_INVALID');
      const sequence=next;
      const value=await seal({scope:prefix,sequence,entry});
      await io.add([...prefix,sequence],value);
      next++; started=true;
    });
    queue=run.catch(()=>{failed=true;});
    return run;
  };
  return {create:entry=>append(entry,true),update:entry=>append(entry,false),
    start:entry=>append(entry,true),write:entry=>append(entry,false)};
}

// Reading is separate from starting work and never grants a lease or executes.
export async function readClearanceJournal(scope, io=indexedIO) {
  const prefix=prefixOf(scope), values=await io.list(prefix);
  if (!Array.isArray(values) || values.length>256) throw Error('CLEARANCE_JOURNAL_INVALID');
  const rows=[];
  for (const [sequence,value] of values.entries()) {
    const row=await unseal(value);
    if (!Array.isArray(row?.scope) || row.scope.length!==prefix.length ||
        row.scope.some((part,index)=>part!==prefix[index]) || row.sequence!==sequence ||
        !row.entry || typeof row.entry!=='object' || Array.isArray(row.entry) || typeof row.entry.state!=='string')
      throw Error('CLEARANCE_JOURNAL_INVALID');
    rows.push(row.entry);
  }
  return rows;
}

// Called only after the original completion event has been verified by Core.
// Atomic add prevents competing recovery attempts from overwriting evidence.
export async function saveRecoveredReceipt(scope, eventId, receiptId, io=indexedIO) {
  const prefix=prefixOf(scope);
  if (scope.kind!=='session' || !id(eventId) || !id(receiptId)) throw Error('CLEARANCE_JOURNAL_INVALID');
  const rows=await readClearanceJournal(scope,io), last=rows.at(-1);
  if (last?.state==='RECEIPT' && last.event_id===eventId && last.receipt_id===receiptId) return;
  if (last?.state!=='FINAL_REPORT_PENDING' || last.event_id!==eventId || !id(last.task_id))
    throw Error('CLEARANCE_JOURNAL_INVALID');
  const sequence=rows.length;
  const entry={state:'RECEIPT',execution_id:scope.execution_id,task_id:last.task_id,event_id:eventId,receipt_id:receiptId,recovered:true};
  await io.add([...prefix,sequence],await seal({scope:prefix,sequence,entry}));
}

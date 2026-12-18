import {verifyActivity} from './anfPreflight';
import {ApiError} from './core';
import {expiredAnfExecution} from './anfReviewExpiry';
import {anfScopeQuery, requestAnf, type AnfInspection} from './anfReview';
import {readAnfTaskMetadata,reviseUnsubmittedAnfReminder} from './anfReviewMetadata';
import {assertCurrentAnfPreparation, clearAnfWorkbookPreparation, freezeAnfWorkbook, recoverFrozenAnfWorkbook, readAnfWorkbookFreeze, anfApplication, anfCanonical, anfMaxOriginalBytes, assertAnfScope, createAnfTask, describeAnfFile, dispatchAnfTask, lookupAnfPreparation,
  normalizeAnfParameters, normalizeAnfSchedule, readAnfTask, scheduleAnfTask, uploadAnfOriginal, type AnfPreview, type AnfPreparedPreview, type AnfCreateBody, type AnfFile, type AnfParameters, type AnfScope, type AnfTask} from './anfReview';

export type AnfSubmission = {
  version: 1; scope: AnfScope; key: string; file: AnfFile; body: AnfCreateBody;
  execution_device?: 'browser'; preparation?: AnfPreparedPreview; freeze_rejected?: boolean;
  phase: 'FREEZE_PENDING' | 'CREATE_PENDING' | 'UPLOAD_PENDING' | 'DISPATCH_PENDING' | 'SCHEDULE_PENDING' | 'COMPLETE';
  attempted: {create: boolean; upload: boolean; dispatch: boolean; schedule?:boolean};
  task_id?: string; task_revision?: number; execution_id?: string; scheduled_for?:string; schedule_id?:string;
};
const storageError = () => new Error('无法安全读取或保存原任务，请保留当前页面和原表，不要重新创建。');
const unknown = () => new ApiError(0, 'NETWORK_UNAVAILABLE', '', 'UNKNOWN');
function storageKey(scope: AnfScope) {
  assertAnfScope(scope);
  return 'ops-anf-review:' + JSON.stringify([scope.employee_id, scope.brand_id, scope.application_id, scope.shop_id]);
}
const keys = (value: object, allowed: string[]) => Object.keys(value).every(k => allowed.includes(k));
function valid(value: unknown, scope: AnfScope): value is AnfSubmission {
  try {
    const v = value as AnfSubmission;
    if (!v || v.version !== 1 || !keys(v, ['version', 'scope', 'key', 'file', 'body', 'phase', 'attempted', 'task_id', 'task_revision', 'execution_id', 'scheduled_for', 'schedule_id', 'preparation', 'freeze_rejected', 'execution_device']) ||
        v.execution_device !== undefined && (v.execution_device !== 'browser' || !v.preparation) ||
        anfCanonical(v.scope) !== anfCanonical(scope) || !/^[A-Za-z0-9_-]{1,160}$/.test(v.key) ||
        !v.file || !keys(v.file, ['name', 'size', 'sha256']) || !Number.isSafeInteger(v.file.size) || v.file.size < 1 || v.file.size > anfMaxOriginalBytes ||
        typeof v.file.name !== 'string' || !/\.xlsx$/i.test(v.file.name) || v.file.name.length > 180 || /[/\\\u0000-\u001f\u007f]/.test(v.file.name) || !/^[a-f0-9]{64}$/.test(v.file.sha256) ||
        !v.body || !keys(v.body, ['brand_id', 'application_id', 'shop_id', 'tool', 'operation', 'standard_sha256', 'parameters']) ||
        v.body.brand_id !== scope.brand_id || v.body.application_id !== anfApplication || v.body.shop_id !== scope.shop_id ||
        v.body.tool !== 'anf' || v.body.operation !== 'activity_review' || v.body.standard_sha256 !== v.file.sha256 ||
        anfCanonical(normalizeAnfParameters(v.body.parameters)) !== anfCanonical(v.body.parameters) ||
        !['FREEZE_PENDING', 'CREATE_PENDING', 'UPLOAD_PENDING', 'DISPATCH_PENDING', 'SCHEDULE_PENDING', 'COMPLETE'].includes(v.phase) ||
        !v.attempted || !keys(v.attempted, ['create', 'upload', 'dispatch', 'schedule']) || !['create', 'upload', 'dispatch'].every(k => typeof v.attempted[k as keyof typeof v.attempted] === 'boolean') ||
        v.task_id !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(v.task_id) ||
        v.task_revision !== undefined && (!Number.isSafeInteger(v.task_revision) || v.task_revision < 1) ||
        v.execution_id !== undefined && !/^[A-Za-z0-9_-]{1,160}$/.test(v.execution_id) ||
        v.scheduled_for!==undefined&&(normalizeAnfSchedule(v.scheduled_for)!==v.scheduled_for||typeof v.attempted.schedule!=='boolean'||v.attempted.dispatch||v.phase==='DISPATCH_PENDING')||
        v.scheduled_for===undefined&&(v.attempted.schedule!==undefined||v.schedule_id!==undefined||v.phase==='SCHEDULE_PENDING')||
        v.schedule_id!==undefined&&!/^[A-Za-z0-9_-]{1,128}$/.test(v.schedule_id)) return false;
    if (v.preparation && (v.preparation.key !== v.key || v.preparation.employee_id !== scope.employee_id || v.preparation.task_id !== v.task_id || v.preparation.original_state !== 'VERIFIED' || !/^[a-f0-9]{64}$/.test(v.preparation.preview_sha256))) return false;
    if (v.freeze_rejected !== undefined && (v.freeze_rejected !== true || !v.preparation || v.phase !== 'FREEZE_PENDING' || !v.attempted.create)) return false;
    if (v.phase === 'FREEZE_PENDING' && (!v.preparation || !v.task_id)) return false;
    return (v.phase === 'FREEZE_PENDING' ? Boolean(v.preparation) : v.phase === 'CREATE_PENDING' ? v.task_id === undefined : v.attempted.create && v.task_id !== undefined && v.task_revision !== undefined) &&
      (!v.attempted.upload || v.attempted.create) && (!v.attempted.dispatch || v.attempted.upload) &&
      (!v.attempted.schedule||v.attempted.upload) &&
      (v.phase !== 'COMPLETE' || v.execution_id !== undefined&&(v.scheduled_for===undefined||v.schedule_id!==undefined));
  } catch {return false;}
}
// Keep the original slot readable. A second file must never replace a receipt still needed by another tab.
function pendingRecords(scope:AnfScope) {
  const primary=storageKey(scope), prefix=primary+':pending:';
  const records:{slot:string;journal:AnfSubmission}[]=[];
  try {
    for(const slot of [primary,...Object.keys(localStorage).filter(name=>name.startsWith(prefix))]){
      const raw=localStorage.getItem(slot);
      if(raw===null)continue;
      const journal:unknown=JSON.parse(raw);
      if(!valid(journal,scope) || slot!==primary && slot!==prefix+journal.key ||
         records.some(row=>row.journal.key===journal.key||row.journal.file.sha256===journal.file.sha256))throw storageError();
      records.push({slot,journal});
    }
    return records;
  } catch {throw storageError();}
}
export function getPendingAnfSubmission(scope:AnfScope, match?:string|Pick<AnfFile,'sha256'>|null):AnfSubmission|null {
  if(match===null)return null;
  return pendingRecords(scope).find(({journal})=>match===undefined ||
    (typeof match==='string'?journal.key===match:journal.file.sha256===match.sha256))?.journal??null;
}
export type AnfSubmissionIdentity={key:string;task_id:string;execution_id:string};
export function findAnfSubmissionForTask(scope:AnfScope,taskId:string,executionId:string):AnfSubmission|null {
  const prefix=storageKey(scope),matches:AnfSubmission[]=[];
  try{
    for(let index=0;index<localStorage.length;index++){
      const key=localStorage.key(index);
      if(key!==prefix&&!key?.startsWith(prefix+':completed:')&&!key?.startsWith(prefix+':pending:'))continue;
      const value:unknown=JSON.parse(localStorage.getItem(key!)??'null');
      if(!valid(value,scope))throw storageError();
      if(value.task_id===taskId&&value.execution_id===executionId){
        if(value.phase!=='COMPLETE'||key!==prefix&&key!==prefix+':completed:'+value.key&&key!==prefix+':pending:'+value.key)throw storageError();
        matches.push(value);
      }
    }
    if(matches.length>1)throw storageError();
    return matches[0]??null;
  }catch{throw storageError();}
}
function save(value: AnfSubmission, expected: AnfSubmission | null) {
  const records=pendingRecords(value.scope), current=records.find(row=>row.journal.key===value.key);
  if (!valid(value, value.scope) || anfCanonical(current?.journal??null) !== anfCanonical(expected) ||
      records.some(r=>r!==current&&r.journal.file.sha256===value.file.sha256)) throw storageError();
  const primary=storageKey(value.scope);
  const key = current?.slot??(records.length ? primary+':pending:'+value.key : primary), encoded = JSON.stringify(value);
  try { localStorage.setItem(key, encoded); if (localStorage.getItem(key) !== encoded) throw storageError(); }
  catch {throw storageError();}
}
async function exclusive<T>(scope: AnfScope, fn: () => Promise<T>): Promise<T> {
  const name = storageKey(scope);
  // Serialize the activity check and the new submission across tabs, including legacy clients.
  if (!navigator.locks) throw storageError();
  return navigator.locks.request(name, {mode: 'exclusive', ifAvailable: true}, lock => {
    if (!lock) throw new Error('原任务正在另一个页面提交，请回到原页面核对。');
    return fn();
  });
}
export async function startAnfSubmission(scope: AnfScope, file: File, parameters: AnfParameters, scheduledFor?:string, preview?:AnfPreview, device?:'browser', signal?:AbortSignal): Promise<AnfSubmission> {
  assertAnfScope(scope);
  const bodyParameters = normalizeAnfParameters(parameters);
  const due=scheduledFor===undefined?undefined:normalizeAnfSchedule(scheduledFor);
  if(due!==undefined&&Date.parse(due)<=Date.now())throw new Error('请选择未来的计划执行时间。');
  const source = await describeAnfFile(file);
  return exclusive(scope, async () => {
    signal?.throwIfAborted();
    const previous=pendingRecords(scope);
    if (previous.some(r=>r.journal.file.sha256===source.sha256)) throw new Error('该原表已有原任务待核对，请重新选择原表查看。');
    const prepared = preview?.preparation;
    if (device && (!prepared || device !== 'browser')) throw storageError();
    if (prepared && (!preview?.preview_sha256 || prepared.employee_id !== scope.employee_id || prepared.original_state !== 'VERIFIED' || preview.standard_sha256 !== source.sha256 || preview.file_name !== source.name || preview.file_size !== source.size)) throw storageError();
    if (prepared) {
      const reference = {...prepared,preview_sha256:preview!.preview_sha256!};
      assertCurrentAnfPreparation(scope,source,reference);
      if (localStorage.getItem(storageKey(scope)+':completed:'+prepared.key) !== null)
        throw new Error('这份原表准备记录已经提交完成，请重新读取原表。');
      if (localStorage.getItem(storageKey(scope)+':unsubmitted:'+prepared.key) !== null)
        throw new Error('这份原表准备记录已归档，请重新读取原表。');
    }
    for(const {journal} of previous){
      if(!prepared||prepared.key===journal.key||prepared.task_id===journal.task_id||!signal)throw storageError();
      if(journal.body.parameters.activity_id!==bodyParameters.activity_id)continue;
      if(await reconcileLocked(journal,signal)!=='clear'){
        throw new Error('该活动的原任务还未确认结束。请在执行记录查看进度，或选择原表核对。新表未提交。');
      }
      signal.throwIfAborted();
      assertCurrentAnfPreparation(scope,source,{...prepared,preview_sha256:preview!.preview_sha256!});
    }
    signal?.throwIfAborted();
    const value: AnfSubmission = {version: 1, scope: {...scope}, ...(device ? {execution_device:device} : {}), key: prepared?.key ?? crypto.randomUUID(), file: source,
      ...(prepared ? {preparation:{...prepared,preview_sha256:preview!.preview_sha256!},task_id:prepared.task_id} : {}),
      body: {brand_id: scope.brand_id, application_id: scope.application_id, shop_id: scope.shop_id, tool: 'anf',
        operation: 'activity_review', standard_sha256: source.sha256, parameters: bodyParameters},
      phase: prepared ? 'FREEZE_PENDING' : 'CREATE_PENDING', attempted: {create: false, upload: false, dispatch: false,...(due?{schedule:false}:{})},...(due?{scheduled_for:due}:{})};
    save(value, null); return JSON.parse(JSON.stringify(value)) as AnfSubmission;
  });
}
function assertMatched(task: AnfTask, journal: AnfSubmission) {
  if (task.execution_device !== journal.execution_device || journal.task_id !== undefined && task.task_id !== journal.task_id || task.standard_sha256 !== journal.file.sha256 ||
      anfCanonical(normalizeAnfParameters(task.parameters)) !== anfCanonical(journal.body.parameters) ||
      journal.task_revision !== undefined && task.revision < journal.task_revision || journal.execution_id !== undefined && task.execution_id !== journal.execution_id) throw new ApiError(200, 'INVALID_RESPONSE');
  for (const file of task.file_archive.inputs.files) {
    if (file.object_id !== 'original' || file.role !== 'frozen_plan_source' || file.name !== journal.file.name || file.sha256 !== journal.file.sha256 || file.size !== journal.file.size) throw new ApiError(200, 'INVALID_RESPONSE');
  }
  if (task.file_archive.inputs.state === 'VERIFIED' && task.file_archive.inputs.files.length !== 1 || task.execution_id && task.file_archive.inputs.state !== 'VERIFIED') throw new ApiError(200, 'INVALID_RESPONSE');
  if(journal.scheduled_for){
    if(task.scheduled_for!==undefined&&normalizeAnfSchedule(task.scheduled_for)!==journal.scheduled_for||
      task.execution_id&&(!task.schedule_id||task.scheduled_for===undefined)||journal.schedule_id!==undefined&&task.schedule_id!==journal.schedule_id)throw new ApiError(200,'INVALID_RESPONSE');
  }else if(task.scheduled_for!==undefined||task.schedule_id!==undefined)throw new ApiError(200,'INVALID_RESPONSE');
}
function observe(journal: AnfSubmission, task: AnfTask): AnfSubmission {
  assertMatched(task, journal);
  const value: AnfSubmission = {...journal, attempted: {...journal.attempted}, task_id: task.task_id, task_revision: task.revision,
    phase: task.execution_id ? 'COMPLETE' : task.file_archive.inputs.state === 'VERIFIED' ? journal.scheduled_for?'SCHEDULE_PENDING':'DISPATCH_PENDING' : 'UPLOAD_PENDING',
    ...(task.execution_id ? {execution_id: task.execution_id} : {}),...(task.schedule_id?{schedule_id:task.schedule_id}:{})};
  // A verified original may have been completed by the first request whose response was lost.
  if (task.file_archive.inputs.state === 'VERIFIED') value.attempted.upload = true;
  if (task.execution_id){if(journal.scheduled_for)value.attempted.schedule=true;else value.attempted.dispatch = true;}
  delete value.freeze_rejected;
  save(value, journal); return value;
}
function waitForRead(delay: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve,reject)=>{
    const timer = setTimeout(()=>{signal.removeEventListener('abort',cancel);resolve();},delay);
    function cancel() {clearTimeout(timer);reject(signal.reason);}
    signal.addEventListener('abort',cancel,{once:true});
  });
}

// A freeze interrupted by an access refresh can still be committing when the first GET returns the draft.
async function readInterruptedFreeze(journal: AnfSubmission, signal: AbortSignal): Promise<AnfTask> {
  if (journal.execution_device !== 'browser' || !journal.preparation || journal.phase !== 'FREEZE_PENDING' ||
      !journal.attempted.create || journal.freeze_rejected) throw storageError();
  for (const delay of [0,500,1000,2000]) {
    if (delay) await waitForRead(delay,signal);
    signal.throwIfAborted();
    if (anfCanonical(getPendingAnfSubmission(journal.scope,journal.key)) !== anfCanonical(journal)) throw storageError();
    const task = await readAnfWorkbookFreeze(journal.scope,journal.preparation,signal);
    signal.throwIfAborted();
    if (task) return task;
  }
  throw unknown();
}

function dispatchPending() {
  return new Error('原任务的提交结果待确认。请保留原表，稍后点击“核对并继续原任务”，不要重复创建。');
}

function uncertainDispatch(error:unknown):error is ApiError {
  return error instanceof ApiError && (error.status===0 || error.status===202 || error.status===408 || error.status>=500);
}

// Core can accept a dispatch several seconds before P4 stores the execution ID.
// Confirm the original key once, then only read the same task. No write is retried.
async function confirmBrowserDispatch(journal:AnfSubmission, signal:AbortSignal, recoverSetup=false):Promise<AnfTask> {
  if (!journal.task_id || journal.execution_device!=='browser' ||
      !(journal.scheduled_for ? journal.attempted.schedule : journal.attempted.dispatch)) throw storageError();
  const deadline = new AbortController();
  const timer = setTimeout(()=>deadline.abort(),20000);
  const reading = AbortSignal.any([signal,deadline.signal]);
  const check = () => {
    reading.throwIfAborted();
    if (anfCanonical(getPendingAnfSubmission(journal.scope,journal.key))!==anfCanonical(journal)) throw storageError();
  };
  let previous:AnfTask|undefined;
  try {
    for (const delay of [0,1000,2000,3000,4000,4000,4000]) {
      if (delay) await waitForRead(delay,reading);
      check();
      try {
        if (!previous) {
          const original = await lookupAnfPreparation(journal.scope,journal.key,reading);
          check();
          if (!original) throw dispatchPending();
          assertMatched(original,journal);
          previous = original;
        }
        const checkUnsent=recoverSetup && !previous.dispatch_issued_at && !previous.execution_id && previous.state==='PREPARED';
        const task = checkUnsent ? await readAnfTask(journal.scope,journal.task_id,reading,true)
          : await readAnfTask(journal.scope,journal.task_id,reading);
        check();
        assertMatched(task,journal);
        if (task.revision<previous.revision || previous.execution_id && task.execution_id!==previous.execution_id ||
            previous.schedule_id && task.schedule_id!==previous.schedule_id) throw new ApiError(200,'INVALID_RESPONSE');
        if (checkUnsent && task.browser_handoff==='unsubmitted' && previous.revision===task.revision &&
            task.file_archive.inputs.state==='VERIFIED' && previous.file_archive.inputs.state==='VERIFIED') {
          await verifyActivity(journal.scope,journal.body.parameters.activity_id,reading);
          check();
          return await submitExecution(journal,reading);
        }
        // Only an explicit return to the original submission can reconcile an
        // interrupted handoff. Both authoritative reads must identify the same
        // frozen setup. P4 rejects changed settings before contacting Core.
        if (recoverSetup && task.browser_handoff==='pending' && previous.browser_handoff==='pending' &&
            !task.schedule_rejection && !previous.schedule_rejection &&
            previous.execution_id===task.execution_id && previous.schedule_id===task.schedule_id &&
            task.dispatch_issued_at && task.dispatch_issued_at===previous.dispatch_issued_at &&
            task.file_archive.inputs.state==='VERIFIED' && previous.file_archive.inputs.state==='VERIFIED' &&
            (journal.scheduled_for ? task.scheduled_for===previous.scheduled_for && !!task.scheduled_for &&
              (task.state==='UNKNOWN' && !task.execution_id || !!task.execution_id &&
              (task.state==='SCHEDULED' && task.schedule_status==='SCHEDULED' || task.state==='QUEUED' && task.schedule_status==='DISPATCHED'))
              : !task.execution_id && task.state==='PREPARED')) {
          const issued=Date.parse(task.scheduled_for??task.dispatch_issued_at);
          if (!Number.isFinite(issued) || issued+7200000<=Date.now()) throw dispatchPending();
          check();
          return await submitExecution(journal,reading);
        }
        if (task.browser_handoff==='pending' && !task.schedule_rejection && !['BLOCKED','CANCELLED'].includes(task.state)) {
          previous = task;
          continue;
        }
        if (task.execution_id || task.schedule_rejection) {
          observe(journal,task);
          return task;
        }
        // The schedule projection is UNKNOWN between saving the due time and receiving Core's receipt.
        const awaitingSchedule=task.state==='UNKNOWN' && journal.scheduled_for && task.scheduled_for;
        if ((task.state!=='PREPARED' && !awaitingSchedule) || task.file_archive.inputs.state!=='VERIFIED') {
          throw new Error('原任务已不能继续提交，请查看原任务状态，不要重复创建。');
        }
        previous = task;
      } catch (error) {
        check();
        if (!uncertainDispatch(error)) throw error;
      }
    }
    throw dispatchPending();
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.signal.aborted) throw dispatchPending();
    throw error;
  } finally {clearTimeout(timer);}
}

async function submitExecution(journal:AnfSubmission,signal:AbortSignal):Promise<AnfTask> {
  if (!journal.task_id) throw storageError();
  const metadata=journal.execution_device==='browser' ? readAnfTaskMetadata(journal.scope,journal.key) : null;
  if(journal.execution_device==='browser' && !metadata) throw storageError();
  const config=metadata?[{display_name:metadata.name.display_name,notification:metadata.notification?.preference??null}] as const:[] as const;
  let task:AnfTask;
  try {
    task = journal.scheduled_for
      ? await scheduleAnfTask(journal.scope,journal.task_id,journal.scheduled_for,signal,...config)
      : await dispatchAnfTask(journal.scope,journal.task_id,signal,...config);
  } catch (error) {
    if (journal.execution_device!=='browser' || signal.aborted || !uncertainDispatch(error) || error.outcome!=='UNKNOWN') throw error;
    return confirmBrowserDispatch(journal,signal);
  }
  signal.throwIfAborted();
  const observed = observe(journal,task);
  if (task.execution_id) return task;
  if (journal.execution_device==='browser' && task.state==='PREPARED') return confirmBrowserDispatch(observed,signal);
  throw unknown();
}

export async function resumeAnfSubmission(scope: AnfScope, file: File, signal: AbortSignal, expectedKey:string,
  waitForOriginal: (receipt:Promise<AnfTask>)=>Promise<AnfTask> = receipt=>receipt, recoveringFreeze?: AnfSubmission, explicit=true): Promise<AnfTask> {
  return exclusive(scope, async () => {
    let journal = getPendingAnfSubmission(scope,expectedKey); if (!journal||journal.key!==expectedKey) throw storageError();
    if (recoveringFreeze && anfCanonical(journal) !== anfCanonical(recoveringFreeze)) throw storageError();
    const source = await describeAnfFile(file);
    if (anfCanonical(source) !== anfCanonical(journal.file)) throw new Error('所选文件与原任务不一致，请选择同一份原表。');
    signal.throwIfAborted();
    if (journal.execution_device==='browser' && !journal.execution_id && (journal.attempted.dispatch || journal.attempted.schedule)) {
      return confirmBrowserDispatch(journal,signal,explicit);
    }
    let task: AnfTask;
    if (recoveringFreeze) {
      task = await readInterruptedFreeze(journal,signal);
      journal = observe(journal,task);
    } else if (journal.preparation && journal.phase === 'FREEZE_PENDING') {
      let observed: AnfTask | null = null;
      if (journal.attempted.create) {
        observed = journal.freeze_rejected
          ? await readAnfWorkbookFreeze(scope,journal.preparation,signal)
          : await recoverFrozenAnfWorkbook(scope,journal.preparation,signal);
      }
      if (observed) task = observed;
      else {
        const next = {...journal,attempted:{...journal.attempted,create:true}};
        delete next.freeze_rejected;
        save(next,journal); journal = next;
        try {task = await freezeAnfWorkbook(scope,journal.body.parameters,journal.preparation!,signal,...(journal.execution_device ? [journal.execution_device] as const : [] as const));}
        catch(error) {
          if (error instanceof ApiError && error.outcome === 'NOT_APPLIED' &&
              (error.status === 401 || error.status === 403 || error.status === 409 && error.code === 'PREVIEW_BINDING_MISMATCH')) {
            const rejected = {...journal,freeze_rejected:true}; save(rejected,journal);
          }
          throw error;
        }
      }
      journal = observe(journal,task);
    } else if (journal.attempted.create) {
      const recovered = await lookupAnfPreparation(scope, journal.key, signal);
      if (!recovered) throw unknown();
      assertMatched(recovered, journal);
      task = await readAnfTask(scope, recovered.task_id, signal);
      if (task.revision < recovered.revision) throw new ApiError(200, 'INVALID_RESPONSE');
      journal = observe(journal, task);
    } else {
      const next = {...journal, attempted: {...journal.attempted, create: true}};
      save(next, journal); journal = next;
      task = await createAnfTask(scope, journal.body, journal.key, signal);
      journal = observe(journal, task);
    }
    if (task.execution_id && task.browser_handoff==='pending' && journal.scheduled_for)
      return confirmBrowserDispatch(journal,signal,explicit);
    if (task.execution_id) return task;
    if (task.file_archive.inputs.state !== 'VERIFIED') {
      if (journal.attempted.upload || task.file_archive.inputs.state !== 'NOT_STAGED' || task.file_archive.inputs.files.length || task.state !== 'AWAITING_ORIGINAL') throw unknown();
      signal.throwIfAborted();
      const next = {...journal, attempted: {...journal.attempted, upload: true}};
      save(next, journal); journal = next;
      task = await waitForOriginal(uploadAnfOriginal(scope, task.task_id, file, signal));
      signal.throwIfAborted();
      journal = observe(journal, task);
      if (task.file_archive.inputs.state !== 'VERIFIED') throw unknown();
    }
    if(journal.scheduled_for){
      if(task.schedule_rejection)return task;
      if(journal.attempted.schedule||task.dispatch_issued_at||task.state!=='PREPARED')throw unknown();
      const next={...journal,attempted:{...journal.attempted,schedule:true}};
      save(next,journal);
      return submitExecution(next,signal);
    }
    if (journal.attempted.dispatch || task.dispatch_issued_at || task.state !== 'PREPARED') throw unknown();
    const next = {...journal, attempted: {...journal.attempted, dispatch: true}};
    save(next, journal);
    return submitExecution(next,signal);
  });
}

// A changed time is permitted only after a fresh authoritative read proves
// that the original scheduled write did not apply. It is still the same task.
export async function correctRejectedAnfSchedule(scope:AnfScope,expectedKey:string,dueAt:string,signal:AbortSignal,remindAt?:string):Promise<AnfTask>{
  return exclusive(scope,async()=>{
    const original=getPendingAnfSubmission(scope,expectedKey),due=normalizeAnfSchedule(dueAt);
    if(!original||original.key!==expectedKey||!original.task_id||!original.scheduled_for||original.execution_id||
      !original.attempted.schedule||due===original.scheduled_for||Date.parse(due)<=Date.now())throw storageError();
    const task=await readAnfTask(scope,original.task_id,signal);assertMatched(task,original);
    if(!task.schedule_rejection||normalizeAnfSchedule(task.schedule_rejection.due_at)!==original.scheduled_for||
      task.execution_id||task.schedule_id||task.file_archive.inputs.state!=='VERIFIED')throw unknown();
    signal.throwIfAborted();
    const history=storageKey(scope)+':schedule-rejected:'+original.key+':'+encodeURIComponent(original.scheduled_for);
    const encoded=JSON.stringify(original),previous=localStorage.getItem(history);
    if(previous!==null&&previous!==encoded)throw storageError();
    localStorage.setItem(history,encoded);if(localStorage.getItem(history)!==encoded)throw storageError();
    const metadata=readAnfTaskMetadata(scope,original.key);
    if(metadata?.notification?.preference.remind_at!==undefined){
      if(remindAt===undefined)throw new Error('请同时确认新的提醒时间，不会自动修改或关闭原提醒。');
      await reviseUnsubmittedAnfReminder(scope,original.key,original.task_id,original.scheduled_for,due,remindAt,signal);
    }else if(remindAt!==undefined)throw new Error('本次只修正原排期，不新增提醒设置。');
    const next:AnfSubmission={...original,scheduled_for:due,phase:'SCHEDULE_PENDING',attempted:{...original.attempted,schedule:true}};
    save(next,original);
    return submitExecution(next,signal);
  });
}
export async function archiveCompletedAnfSubmission(scope: AnfScope, expected:AnfSubmissionIdentity): Promise<void> {
  return exclusive(scope, async () => {
    const value = getPendingAnfSubmission(scope,expected.key);
    if (!value || value.phase !== 'COMPLETE'||value.key!==expected.key||value.task_id!==expected.task_id||value.execution_id!==expected.execution_id) throw storageError();
    archiveLocked(value);
  });
}

function archiveLocked(value:AnfSubmission) {
  const {scope} = value, key = storageKey(scope), encoded = JSON.stringify(value);
  const slot=pendingRecords(scope).find(r=>r.journal.key===value.key)?.slot;
  const historyKey = key + (value.phase === 'COMPLETE' ? ':completed:' : ':unsubmitted:') + value.key;
  try {
    if (!slot||anfCanonical(getPendingAnfSubmission(scope,value.key)) !== anfCanonical(value)) throw storageError();
    const previous = localStorage.getItem(historyKey);
    if (previous !== null && previous !== encoded) throw storageError();
    localStorage.setItem(historyKey, encoded); if (localStorage.getItem(historyKey) !== encoded) throw storageError();
    if (value.preparation) clearAnfWorkbookPreparation(scope,value.key);
    if (anfCanonical(getPendingAnfSubmission(scope,value.key)) !== anfCanonical(value)) throw storageError();
    localStorage.removeItem(slot); if (localStorage.getItem(slot) !== null) throw storageError();
  } catch {throw storageError();}
}

// A draft can also hold a browser job. A null frozen task alone is insufficient.
async function unusedWorkbook(journal:AnfSubmission, signal:AbortSignal) {
  const {scope,preparation,file} = journal;
  if (!preparation || journal.attempted.create && !journal.freeze_rejected) return false;
  const params = anfScopeQuery(scope);
  params.set('idempotency_key',journal.key);
  const data = await requestAnf('anf/workbook-preparations?' + params,signal) as {
    status:string; scope:AnfInspection['scope']; preparation:unknown; browser_job?:unknown;
    task:unknown; inspection:AnfInspection & {browser_job?:unknown};
  };
  const {inspection} = data;
  const identity = {key:journal.key,task_id:journal.task_id,employee_id:scope.employee_id,original_state:'VERIFIED'};
  return data.status === 'FOUND' && data.task === null && data.browser_job === undefined && inspection.browser_job === undefined &&
    data.scope.brand_id === scope.brand_id && data.scope.application_id === scope.application_id && data.scope.shop_id === scope.shop_id &&
    data.scope.brand === (scope.shop_id==='ANF0S01'?'ANF':'HCO') &&
    anfCanonical(inspection.scope) === anfCanonical(data.scope) && anfCanonical(data.preparation) === anfCanonical(identity) &&
    anfCanonical(inspection.preparation) === anfCanonical(identity) && inspection.file_name === file.name &&
    inspection.file_size === file.size && inspection.standard_sha256 === file.sha256;
}

type Recovery='clear'|'active'|'queued'|'unknown';
export async function reconcileAnfSubmission(scope:AnfScope, signal:AbortSignal, key?:string): Promise<Recovery> {
  try {
    return await exclusive(scope,async () => {
      signal.throwIfAborted();
      const journal = getPendingAnfSubmission(scope,key);
      return journal ? reconcileLocked(journal,signal) : 'clear';
    });
  } catch {return 'unknown';}
}

async function reconcileLocked(journal:AnfSubmission,signal:AbortSignal):Promise<Recovery> {
  const {scope,attempted,phase}=journal;
  const checkMissing=async ():Promise<Recovery>=>{
    if (phase!=='COMPLETE' || !journal.task_id || !journal.execution_id ||
      !await expiredAnfExecution(scope,journal.task_id,journal.execution_id,signal)) return 'unknown';
    signal.throwIfAborted();
    archiveLocked(journal);
    return 'clear';
  };
  try {
      if (phase === 'CREATE_PENDING' || phase === 'FREEZE_PENDING') {
        if (journal.execution_id || journal.schedule_id || journal.task_revision || attempted.upload || attempted.dispatch || attempted.schedule ||
            (phase === 'CREATE_PENDING' ? attempted.create || journal.preparation : !await unusedWorkbook(journal,signal))) return 'unknown';
        signal.throwIfAborted();
        archiveLocked(journal);
        return 'clear';
      }
      if (!journal.task_id || !(journal.scheduled_for ? attempted.schedule : attempted.dispatch)) return 'unknown';
      const original = await lookupAnfPreparation(scope,journal.key,signal);
      signal.throwIfAborted();
      if (!original) return await checkMissing();
      assertMatched(original,journal);
      const task = await readAnfTask(scope,journal.task_id,signal);
      signal.throwIfAborted();
      assertMatched(task,journal);
      if (journal.execution_device==='browser' && !journal.execution_id && !original.execution_id && !task.execution_id &&
          original.browser_handoff==='expired' && task.browser_handoff==='expired' && original.revision===task.revision &&
          original.dispatch_issued_at===task.dispatch_issued_at && original.scheduled_for===task.scheduled_for &&
          original.file_archive.inputs.state==='VERIFIED' && task.file_archive.inputs.state==='VERIFIED') {
        archiveLocked(journal);
        return 'clear';
      }
      if (!task.execution_id || task.revision < original.revision ||
          original.execution_id && task.execution_id !== original.execution_id ||
          original.schedule_id && task.schedule_id !== original.schedule_id ||
          anfCanonical(getPendingAnfSubmission(scope,journal.key)) !== anfCanonical(journal)) return 'unknown';
      if (task.browser_handoff==='registered' && journal.execution_device==='browser' &&
          original.browser_handoff==='registered' && original.execution_id===task.execution_id) {
        // The authenticated worker already owns the original. The journal only
        // protects incomplete submissions and must not block the next activity.
        archiveLocked(journal.phase==='COMPLETE'?journal:observe(journal,task));
        return 'clear';
      }
      const expired=task.state==='QUEUED' && await expiredAnfExecution(scope,task.task_id,task.execution_id,signal);
      signal.throwIfAborted();
      if (expired || ['FAILED','CANCELLED','COMPLETED','INCOMPLETE','SUCCEEDED','BLOCKED'].includes(task.state)) {
        if (task.schedule_status === 'SCHEDULED') return 'unknown';
        archiveLocked(journal.phase === 'COMPLETE' ? journal : observe(journal,task));
        return 'clear';
      }
      if (task.browser_handoff==='pending') return 'unknown';
      if (task.state === 'QUEUED' || task.state === 'SCHEDULED') return 'queued';
      return ['CLAIMED','RUNNING','WAITING_FOR_USER','AUTH_EXPIRED','UPLOAD_PENDING','VALIDATING','ARCHIVE_PENDING']
        .includes(task.state) ? 'active' : 'unknown';
  } catch (cause) {
    if (cause instanceof ApiError && cause.status===404) return checkMissing();
    return 'unknown';
  }
}

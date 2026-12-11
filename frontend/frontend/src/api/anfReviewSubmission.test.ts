import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {webcrypto} from 'node:crypto';
import {createElement} from 'react';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import AnfReviewPreparation from '../workspace/AnfReviewPreparation';
import * as metadata from './anfReviewMetadata';
import {anfMaxOriginalBytes, describeAnfFile, type AnfScope} from './anfReview';
import {prepareAnfTaskMetadata,readAnfTaskMetadata} from './anfReviewMetadata';
import {archiveCompletedAnfSubmission, findAnfSubmissionForTask, getPendingAnfSubmission, resumeAnfSubmission, startAnfSubmission,correctRejectedAnfSchedule} from './anfReviewSubmission';

const scope: AnfScope = {employee_id: 'employee', brand_id: 'e4df136a99874a164cf5910e8f8921c9', application_id: 'p4-anf-hco-review', shop_id: 'ANF-shop'};
const parameters = {activity_id: 'P123', sheets: ['current'], baseline_sheet: null, filters: [], product_source: 'DATA_QUERY' as const};

it('权威确认未生效后修正同一任务时间，不重建、不立即执行',async()=>{
  const f=file(),api=await server(f),original=await startAnfSubmission(scope,f,parameters,'2035-01-02T02:00:00Z');api.controls.rejectSchedule=true;
  await expect(resumeAnfSubmission(scope,f,signal(),original.key)).rejects.toBeTruthy();
  expect((await resumeAnfSubmission(scope,f,signal(),original.key)).schedule_rejection?.outcome).toBe('NOT_APPLIED');
  api.controls.rejectSchedule=false;const before=api.calls.length;
  const result=await correctRejectedAnfSchedule(scope,original.key,'2035-01-03T02:00:00Z',signal());
  expect(api.calls.slice(before)).toEqual(['read','schedule']);expect(result.task_id).toBe('task-1');
  expect(getPendingAnfSubmission(scope)).toMatchObject({key:original.key,scheduled_for:'2035-01-03T02:00:00.000Z',phase:'COMPLETE'});
  expect(api.calls.filter(v=>v==='create')).toHaveLength(1);expect(api.calls.filter(v=>v==='upload')).toHaveLength(1);expect(api.calls).not.toContain('dispatch');
  const history=key()+':schedule-rejected:'+original.key+':'+encodeURIComponent('2035-01-02T02:00:00.000Z');
  expect(JSON.parse(localStorage.getItem(history)!)).toMatchObject({scheduled_for:'2035-01-02T02:00:00.000Z',task_id:result.task_id});
});
it('原计划未知但已经接受时不允许改时间或再派发',async()=>{
  const f=file(),api=await server(f),original=await startAnfSubmission(scope,f,parameters,'2035-01-02T02:00:00Z');api.controls.lose='schedule';
  await expect(resumeAnfSubmission(scope,f,signal(),original.key)).rejects.toBeTruthy();const before=api.calls.length;
  await expect(correctRejectedAnfSchedule(scope,original.key,'2035-01-03T02:00:00Z',signal())).rejects.toBeTruthy();
  expect(api.calls.slice(before)).toEqual(['read']);expect(api.calls.filter(v=>v==='schedule')).toHaveLength(1);expect(api.calls).not.toContain('dispatch');
});
it('修正响应丢失后保留新时间，原键只读恢复，不再次POST',async()=>{
  const f=file(),api=await server(f),original=await startAnfSubmission(scope,f,parameters,'2035-01-02T02:00:00Z');api.controls.rejectSchedule=true;
  await expect(resumeAnfSubmission(scope,f,signal(),original.key)).rejects.toBeTruthy();api.controls.rejectSchedule=false;api.controls.lose='schedule';
  await expect(correctRejectedAnfSchedule(scope,original.key,'2035-01-03T02:00:00Z',signal())).rejects.toBeTruthy();
  expect(getPendingAnfSubmission(scope)).toMatchObject({key:original.key,scheduled_for:'2035-01-03T02:00:00.000Z'});
  const before=api.calls.length;expect((await resumeAnfSubmission(scope,f,signal(),original.key)).schedule_id).toBe('schedule-1');
  expect(api.calls.slice(before)).toEqual(['lookup','read']);expect(api.calls.filter(v=>v==='schedule')).toHaveLength(2);
});
it('原时间历史不能落盘时不发送修正请求',async()=>{
  const f=file(),api=await server(f),original=await startAnfSubmission(scope,f,parameters,'2035-01-02T02:00:00Z');api.controls.rejectSchedule=true;
  await expect(resumeAnfSubmission(scope,f,signal(),original.key)).rejects.toBeTruthy();api.controls.rejectSchedule=false;
  const realSet=Storage.prototype.setItem;vi.spyOn(Storage.prototype,'setItem').mockImplementation(function(this:Storage,name,value){if(name.includes(':schedule-rejected:'))throw Error('storage unavailable');return realSet.call(this,name,value);});
  const before=api.calls.length;await expect(correctRejectedAnfSchedule(scope,original.key,'2035-01-03T02:00:00Z',signal())).rejects.toBeTruthy();
  expect(api.calls.slice(before)).toEqual(['read']);expect(getPendingAnfSubmission(scope)?.scheduled_for).toBe('2035-01-02T02:00:00.000Z');
});
const signal = () => new AbortController().signal;
function file(contents = 'synthetic') {const f = new File([contents], 'plan.xlsx'); Object.defineProperty(f, 'arrayBuffer', {value: async () => new TextEncoder().encode(contents).buffer}); return f;}
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status});
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const key = () => 'ops-anf-review:' + JSON.stringify([scope.employee_id, scope.brand_id, scope.application_id, scope.shop_id]);
function originalOfSize(size:number) {
  const bytes=new Uint8Array(size), original=new File([bytes],'large-original.xlsx');
  Object.defineProperty(original,'arrayBuffer',{value:async()=>bytes.buffer});
  return original;
}
it.each([15*1024**2,anfMaxOriginalBytes])('preserves a %i-byte original through durable submission and recovery without repeating writes',async size=>{
  const original=originalOfSize(size), api=await server(original), journal=await startAnfSubmission(scope,original,parameters);
  expect(getPendingAnfSubmission(scope)).toMatchObject({key:journal.key,file:{size},attempted:{create:false,upload:false,dispatch:false}});
  expect(api.calls).toEqual([]);
  api.controls.lose='upload';
  await expect(resumeAnfSubmission(scope,original,signal(),journal.key)).rejects.toBeTruthy();
  expect(getPendingAnfSubmission(scope)).toMatchObject({key:journal.key,file:{size},attempted:{create:true,upload:true,dispatch:false}});
  const recovered=await resumeAnfSubmission(scope,original,signal(),journal.key);
  expect(recovered.file_archive.inputs.files[0]).toMatchObject({size,sha256:journal.file.sha256,name:original.name});
  expect(getPendingAnfSubmission(scope)).toMatchObject({key:journal.key,phase:'COMPLETE',file:{size},task_id:recovered.task_id,execution_id:recovered.execution_id});
  expect(api.calls.filter(c=>c==='create')).toHaveLength(1);
  expect(api.calls.filter(c=>c==='upload')).toHaveLength(1);
  expect(api.calls.filter(c=>c==='dispatch')).toHaveLength(1);
});
it('rejects an original above the shared twenty MiB limit before journal or remote writes',async()=>{
  const fetcher=vi.fn();vi.stubGlobal('fetch',fetcher);
  await expect(startAnfSubmission(scope,originalOfSize(anfMaxOriginalBytes+1),parameters)).rejects.toBeTruthy();
  expect(fetcher).not.toHaveBeenCalled();expect(getPendingAnfSubmission(scope)).toBeNull();
});
beforeEach(() => {
  localStorage.clear(); vi.stubGlobal('crypto', webcrypto);
  const active = new Set<string>();
  vi.stubGlobal('navigator', {locks: {request: async (name: string, _options: unknown, callback: (lock: object | null) => Promise<unknown>) => {
    if (active.has(name)) return callback(null);
    active.add(name); try {return await callback({name});} finally {active.delete(name);}
  }}});
  vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-ops-core-csrf=synthetic');
});
afterEach(() => {cleanup(); localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks();});

async function server(f: File) {
  const source = await describeAnfFile(f), calls: string[] = [];
  let row: Record<string, any> | null = null;
  const controls = {lose: '', forbid: '', lookup: 'FOUND', rejectSchedule:false, delta: {} as Record<string, unknown>};
  const fetcher = vi.fn(async (url: string, options: RequestInit) => {
    const method = options.method ?? 'GET', path = new URL(url, 'https://portal.test').pathname;
    if(path.startsWith('/api/core/v1/operations/')){calls.push('operation-read');return answer({error:{code:'RESOURCE_NOT_FOUND'}},404);}
    const action = method === 'POST' && path.endsWith('/tasks') ? 'create' : method === 'PUT' ? 'upload' : method === 'POST'&&path.endsWith('/schedule')?'schedule':method === 'POST' ? 'dispatch' : path.includes('task-preparations') ? 'lookup' : 'read';
    calls.push(action);
    if (action === controls.forbid) return answer({detail: 'FORBIDDEN'}, 403);
    if (action === 'create') {
      const journal = getPendingAnfSubmission(scope)!;
      expect(journal.attempted.create).toBe(true); expect(new Headers(options.headers).get('Idempotency-Key')).toBe(journal.key);
      const body = JSON.parse(options.body as string);
      row = {...copy(body), employee_id: scope.employee_id, task_id: 'task-1', brand: 'ANF', tool: 'anf', pilot: 1,
        execution_contract: 'af-hco-review-v1', state: 'AWAITING_ORIGINAL', revision: 1,
        file_archive: {state: 'PENDING', inputs: {state: 'NOT_STAGED', files: []}, output: {state: 'NOT_STAGED', files: []}}};
    }
    if (action === 'upload') {
      expect(getPendingAnfSubmission(scope)!.attempted.upload).toBe(true);
      row!.file_archive.inputs = {state: 'VERIFIED', files: [{object_id: 'original', role: 'frozen_plan_source', name: source.name, size: source.size,
        sha256: source.sha256, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', operation_id: 'op-1', file_id: 'file-1'}]};
      row!.state = 'PREPARED'; row!.revision++;
    }
    if (action === 'dispatch') {
      expect(getPendingAnfSubmission(scope)!.attempted.dispatch).toBe(true);
      row!.execution_id = 'execution-1'; row!.state = 'QUEUED'; row!.dispatch_issued_at = '2026-12-07T00:00:00Z'; row!.revision++;
    }
    if(action==='schedule'){
      expect(getPendingAnfSubmission(scope)!.attempted.schedule).toBe(true);
      expect(getPendingAnfSubmission(scope)!.attempted.dispatch).toBe(false);
      const due=JSON.parse(options.body as string).due_at;
      expect(due).toBe(getPendingAnfSubmission(scope)!.scheduled_for);
      if(controls.rejectSchedule){
        row!.scheduled_for=due;row!.dispatch_issued_at='2026-12-07T00:00:00Z';row!.state='PREPARED';row!.revision++;
        row!.schedule_rejection={outcome:'NOT_APPLIED',due_at:due,code:'REVIEW_SCHEDULE_OUTSIDE_BINDING'};
        return answer({detail:'REVIEW_SCHEDULE_OUTSIDE_BINDING'},422);
      }
      delete row!.schedule_rejection;
      row!.execution_id='execution-1';row!.schedule_id='schedule-1';row!.scheduled_for=due.replace('Z','+00:00');
      row!.schedule_status='SCHEDULED';row!.state='SCHEDULED';row!.dispatch_issued_at='2026-12-07T00:00:00Z';row!.revision++;
    }
    if (action === controls.lose) {controls.lose = ''; throw new Error('response lost');}
    if (action === 'lookup') {
      const journal = getPendingAnfSubmission(scope)!; expect(new URL(url, 'https://portal.test').searchParams.get('idempotency_key')).toBe(journal.key);
      return answer({status: row && controls.lookup === 'FOUND' ? 'FOUND' : 'NOT_FOUND', scope: {brand_id: scope.brand_id, application_id: scope.application_id, shop_id: scope.shop_id, brand: 'ANF'},
        task: row && controls.lookup === 'FOUND' ? {...copy(row), ...controls.delta} : null});
    }
    return row ? answer({...copy(row), ...controls.delta}) : answer({detail: 'TASK_NOT_FOUND'}, 404);
  });
  vi.stubGlobal('fetch', fetcher);
  return {calls, controls, fetcher, current: () => row!};
}
it.each(['dispatch','schedule','unmount','scope-change'] as const)('例行核权跨过在途原件 PUT，按 %s 结果继续或停止',async outcome=>{
  const original=file(), api=await server(original);
  const plannedTime=outcome==='schedule'?'2035-01-02T02:00:00Z':null;
  const journal=await startAnfSubmission(scope,original,parameters,plannedTime??undefined);
  const settings=await prepareAnfTaskMetadata(scope,journal.key,'合成复查');
  const confirm=vi.spyOn(metadata,'confirmAnfTaskMetadata').mockResolvedValue(settings);
  let uploadSignal:AbortSignal|undefined, finishUpload!:()=>void;
  vi.stubGlobal('fetch',async (url:string,options:RequestInit)=>{
    if(options.method==='PUT'&&url.endsWith('/tasks/task-1/original')){
      expect(options.body).toBe(original);
      uploadSignal=options.signal!;
      await new Promise<void>(resolve=>{finishUpload=resolve;});
    }
    return api.fetcher(url,options);
  });
  const props={scope,taskName:'合成复查',plannedTime,onBack:vi.fn(),onDenied:vi.fn()};
  const view=render(createElement(AnfReviewPreparation,props));
  fireEvent.change(screen.getByLabelText('Excel 原表'),{target:{files:[original]}});
  fireEvent.click(screen.getByRole('button',{name:'核对并继续原任务'}));
  await waitFor(()=>expect(uploadSignal).toBeDefined());
  view.rerender(createElement(AnfReviewPreparation,{...props,suspended:true}));
  expect(uploadSignal!.aborted).toBe(false);
  if(outcome==='unmount'){
    view.unmount();
    expect(uploadSignal!.aborted).toBe(true);
  }
  await act(async()=>finishUpload());
  expect(api.calls).toEqual(['create','upload']);
  expect(confirm).not.toHaveBeenCalled();
  expect(getPendingAnfSubmission(scope)?.attempted).toMatchObject({upload:true,dispatch:false});
  if(outcome==='unmount'){
    // The server accepted the body even though the original caller left before the receipt.
    const recovered=await resumeAnfSubmission(scope,original,signal(),journal.key);
    expect(recovered.task_id).toBe('task-1');
    expect(api.calls).toEqual(['create','upload','lookup','read','dispatch']);
    return;
  }
  if(outcome==='scope-change'){
    await act(async()=>view.rerender(createElement(AnfReviewPreparation,{...props,suspended:true,scope:{...scope,employee_id:'other'}})));
    expect(uploadSignal!.aborted).toBe(true);
    expect(api.calls).toEqual(['create','upload']);
    expect(confirm).not.toHaveBeenCalled();
    return;
  }
  view.rerender(createElement(AnfReviewPreparation,props));
  await waitFor(()=>expect(confirm).toHaveBeenCalledTimes(1));
  expect(api.calls.filter(c=>c!=='read')).toEqual(['create','upload',outcome]);
  expect(getPendingAnfSubmission(scope)).toMatchObject({key:journal.key,task_id:'task-1',phase:'COMPLETE'});
});
it('persists original key, file SHA and normalized full snapshot before the first write, then keeps COMPLETE for explicit archive', async () => {
  const f = file(), api = await server(f), pending = await startAnfSubmission(scope, f, parameters);
  expect(api.calls).toEqual([]); expect(pending.body.parameters).toEqual({activity_id: 'P123', sheets: ['current'], filters: [], product_source: 'DATA_QUERY'});
  parameters.sheets.push('not-in-snapshot'); expect(getPendingAnfSubmission(scope)!.body.parameters.sheets).toEqual(['current']); parameters.sheets.pop();
  const result = await resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key); expect(result.execution_id).toBe('execution-1');
  expect(api.calls).toEqual(['create', 'upload', 'dispatch']); expect(getPendingAnfSubmission(scope)!.phase).toBe('COMPLETE');
  await expect(startAnfSubmission(scope, f, parameters)).rejects.toThrow('原任务');
  await archiveCompletedAnfSubmission(scope,{key:getPendingAnfSubmission(scope)!.key,task_id:'task-1',execution_id:'execution-1'}); expect(getPendingAnfSubmission(scope)).toBeNull();
  expect(JSON.parse(localStorage.getItem(key() + ':completed:' + pending.key)!)).toMatchObject({task_id: 'task-1', execution_id: 'execution-1', phase: 'COMPLETE'});
});
it('提前排期必须确认新提醒，保留原接收人和操作号，先落盘后POST',async()=>{
  const f=file(),api=await server(f),original=await startAnfSubmission(scope,f,parameters,'2035-01-10T02:00:00Z');
  const settings=await prepareAnfTaskMetadata(scope,original.key,'AF复查',{enabled:true,kind:'person',recipient_id:'cd2a1cb3-aa2d-4a52-87b2-145729f13ef9',remind_at:'2035-01-09T02:00:00Z'});
  api.controls.rejectSchedule=true;await expect(resumeAnfSubmission(scope,f,signal(),original.key)).rejects.toBeTruthy();api.controls.rejectSchedule=false;
  await expect(correctRejectedAnfSchedule(scope,original.key,'2035-01-03T02:00:00Z',signal())).rejects.toThrow('同时确认');
  expect(api.calls.filter(v=>v==='schedule')).toHaveLength(1);
  await correctRejectedAnfSchedule(scope,original.key,'2035-01-03T02:00:00Z',signal(),'2035-01-03T01:00:00Z');
  expect(readAnfTaskMetadata(scope,original.key)?.notification).toEqual({...settings.notification,preference:{...settings.notification!.preference,remind_at:'2035-01-03T01:00:00.000Z'}});
  expect(api.calls.filter(v=>v==='schedule')).toHaveLength(2);expect(api.calls.filter(v=>v==='operation-read')).toHaveLength(2);expect(api.calls).not.toContain('dispatch');
});
it.each(['create', 'upload', 'dispatch'])('recovers lost %s response by original-key lookup and original-task read, without repeating that write', async lost => {
  const f = file(), api = await server(f); const initial = await startAnfSubmission(scope, f, parameters); api.controls.lose = lost;
  await expect(resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key)).rejects.toMatchObject({outcome: 'UNKNOWN'});
  expect(getPendingAnfSubmission(scope)!.key).toBe(initial.key);
  const result = await resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key); expect(result.task_id).toBe('task-1');
  expect(api.calls.filter(a => a === 'create')).toHaveLength(1); expect(api.calls.filter(a => a === 'upload')).toHaveLength(1); expect(api.calls.filter(a => a === 'dispatch')).toHaveLength(1);
  expect(api.calls).toContain('lookup'); expect(api.calls).toContain('read');
});
it('does not treat NOT_FOUND as proof that an unknown creation was not applied', async () => {
  const f = file(), api = await server(f); await startAnfSubmission(scope, f, parameters); api.controls.lose = 'create';
  await expect(resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key)).rejects.toThrow(); api.controls.lookup = 'NOT_FOUND';
  const stored = getPendingAnfSubmission(scope);
  await expect(resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key)).rejects.toMatchObject({outcome: 'UNKNOWN'});
  expect(getPendingAnfSubmission(scope)).toEqual(stored); expect(api.calls).toEqual(['create', 'lookup']);
});
it.each(['upload', 'dispatch'])('does not replay denied or still-pending %s and retains all journal fields', async denied => {
  const f = file(), api = await server(f); await startAnfSubmission(scope, f, parameters); api.controls.forbid = denied;
  await expect(resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key)).rejects.toMatchObject({status: 403}); const stored = getPendingAnfSubmission(scope)!;
  api.controls.forbid = ''; await expect(resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key)).rejects.toMatchObject({outcome: 'UNKNOWN'});
  expect(api.calls.filter(a => a === denied)).toHaveLength(1); expect(getPendingAnfSubmission(scope)!.key).toBe(stored.key);
  expect(getPendingAnfSubmission(scope)!.attempted[denied as 'upload' | 'dispatch']).toBe(true);
});
it.each([{employee_id: 'other'}, {brand_id: 'ac21743329a6a4f80f7be4438c19c5ef'}, {shop_id: 'other'}, {execution_contract: undefined}, {standard_sha256: 'b'.repeat(64)}, {parameters: {...parameters, activity_id: 'P999'}}])('refuses mismatching recovered task: %j', async delta => {
  const f = file(), api = await server(f); await startAnfSubmission(scope, f, parameters); api.controls.lose = 'create'; await expect(resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key)).rejects.toThrow();
  api.controls.delta = delta; await expect(resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key)).rejects.toThrow();
  expect(api.calls.filter(a => ['create', 'upload', 'dispatch'].includes(a))).toEqual(['create']); expect(getPendingAnfSubmission(scope)!.phase).toBe('CREATE_PENDING');
});
it('does not recreate a completed task and rejects revision rewind, changed original bytes or cross-employee resume', async () => {
  const f = file(), api = await server(f); await startAnfSubmission(scope, f, parameters); await resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key);
  expect((await resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key)).task_id).toBe('task-1'); expect(api.calls.filter(a => a === 'dispatch')).toHaveLength(1);
  api.controls.delta = {revision: 1}; await expect(resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key)).rejects.toThrow();
  const before = api.calls.length; await expect(resumeAnfSubmission(scope, file('different'), signal(), getPendingAnfSubmission(scope)!.key)).rejects.toThrow('原表');
  await expect(resumeAnfSubmission({...scope, employee_id: 'other'}, f, signal(), getPendingAnfSubmission(scope)!.key)).rejects.toThrow(); expect(api.calls.length).toBe(before);
});
it('refuses corrupt storage and does not send a write when marking attempted cannot be persisted', async () => {
  const f = file(), api = await server(f); await startAnfSubmission(scope, f, parameters);
  const old = localStorage.getItem(key())!;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {throw new Error('quota');});
  await expect(resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key)).rejects.toThrow('保存原任务'); expect(api.calls).toEqual([]); expect(localStorage.getItem(key())).toBe(old);
  vi.restoreAllMocks(); localStorage.setItem(key(), 'broken'); expect(() => getPendingAnfSubmission(scope)).toThrow();
  await expect(startAnfSubmission(scope, f, parameters)).rejects.toThrow(); expect(api.calls).toEqual([]);
});
it('does not discard unknown journal or clear a complete one before archive readback succeeds', async () => {
  const f = file(), api = await server(f); await startAnfSubmission(scope, f, parameters);
  await expect(archiveCompletedAnfSubmission(scope,{key:getPendingAnfSubmission(scope)!.key,task_id:'task-1',execution_id:'execution-1'})).rejects.toThrow(); expect(getPendingAnfSubmission(scope)).not.toBeNull();
  await resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key); const original = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, k: string, v: string) {if (k.includes(':completed:')) throw new Error('quota'); return original.call(this, k, v);});
  await expect(archiveCompletedAnfSubmission(scope,{key:getPendingAnfSubmission(scope)!.key,task_id:'task-1',execution_id:'execution-1'})).rejects.toThrow(); expect(getPendingAnfSubmission(scope)!.phase).toBe('COMPLETE');
});
it('fails closed without native cross-tab serialization and rejects a concurrent resume', async () => {
  const f = file(), api = await server(f); await startAnfSubmission(scope, f, parameters);
  vi.stubGlobal('navigator', {}); await expect(resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key)).rejects.toThrow(); expect(api.calls).toEqual([]);
  vi.stubGlobal('navigator', {locks: {request: async (_name: string, _options: unknown, callback: (lock: null) => unknown) => callback(null)}});
  await expect(resumeAnfSubmission(scope, f, signal(), getPendingAnfSubmission(scope)!.key)).rejects.toThrow('另一个页面'); expect(api.calls).toEqual([]);
});
it('迟到页面不能归档或接续另一标签的新记录，原标识在同一锁内核对',async()=>{
  const f=file(),api=await server(f),first=await startAnfSubmission(scope,f,parameters);
  await resumeAnfSubmission(scope,f,signal(),first.key);
  const identity={key:first.key,task_id:'task-1',execution_id:'execution-1'};
  await archiveCompletedAnfSubmission(scope,identity);
  const next=await startAnfSubmission(scope,f,{...parameters,activity_id:'P456'});
  await resumeAnfSubmission(scope,f,signal(),next.key);const before=getPendingAnfSubmission(scope),calls=api.calls.length;
  await expect(archiveCompletedAnfSubmission(scope,identity)).rejects.toThrow();
  await expect(resumeAnfSubmission(scope,f,signal(),first.key)).rejects.toThrow();
  expect(getPendingAnfSubmission(scope)).toEqual(before);expect(api.calls.length).toBe(calls);
  expect(localStorage.getItem(key()+':completed:'+next.key)).toBeNull();
});
it('原已归档的任务记录可精确查回，缺失/错执行/损坏记录不构成已确认依据',async()=>{
  const f=file();await server(f);const initial=await startAnfSubmission(scope,f,parameters);
  expect(findAnfSubmissionForTask(scope,'task-1','execution-1')).toBeNull();
  await resumeAnfSubmission(scope,f,signal(),initial.key);
  await archiveCompletedAnfSubmission(scope,{key:initial.key,task_id:'task-1',execution_id:'execution-1'});
  expect(findAnfSubmissionForTask(scope,'task-1','execution-1')?.key).toBe(initial.key);
  expect(findAnfSubmissionForTask(scope,'task-1','other')).toBeNull();
  localStorage.setItem(key()+':completed:'+initial.key,'broken');
  expect(()=>findAnfSubmissionForTask(scope,'task-1','execution-1')).toThrow();
});

it('定时意图先持久化，只创建同一个计划和执行，绝不调用立即派发',async()=>{
  const f=file(),api=await server(f),due='2035-01-02T09:30:00+08:00';
  const initial=await startAnfSubmission(scope,f,parameters,due);
  expect(initial.scheduled_for).toBe('2035-01-02T01:30:00.000Z');expect(api.calls).toEqual([]);
  const result=await resumeAnfSubmission(scope,f,signal(),initial.key);
  expect(result.state).toBe('SCHEDULED');expect(api.calls).toEqual(['create','upload','schedule']);
  expect(getPendingAnfSubmission(scope)).toMatchObject({phase:'COMPLETE',schedule_id:'schedule-1',execution_id:'execution-1',attempted:{dispatch:false,schedule:true}});
  await archiveCompletedAnfSubmission(scope,{key:initial.key,task_id:'task-1',execution_id:'execution-1'});
  expect(findAnfSubmissionForTask(scope,'task-1','execution-1')?.scheduled_for).toBe(initial.scheduled_for);
});
it('定时响应丢失后只读找回原计划，不重复排期、不改成立即',async()=>{
  const f=file(),api=await server(f),initial=await startAnfSubmission(scope,f,parameters,'2035-01-02T01:30:00Z');
  api.controls.lose='schedule';await expect(resumeAnfSubmission(scope,f,signal(),initial.key)).rejects.toMatchObject({outcome:'UNKNOWN'});
  expect(getPendingAnfSubmission(scope)?.phase).toBe('SCHEDULE_PENDING');
  const result=await resumeAnfSubmission(scope,f,signal(),initial.key);
  expect(result.schedule_id).toBe('schedule-1');expect(api.calls).toEqual(['create','upload','schedule','lookup','read']);
});
it('未知或被拒的定时仍保留原时间和原键，不能用立即派发补偿',async()=>{
  const f=file(),api=await server(f),initial=await startAnfSubmission(scope,f,parameters,'2035-01-02T01:30:00Z');
  api.controls.forbid='schedule';await expect(resumeAnfSubmission(scope,f,signal(),initial.key)).rejects.toMatchObject({status:403});
  api.controls.forbid='';await expect(resumeAnfSubmission(scope,f,signal(),initial.key)).rejects.toMatchObject({outcome:'UNKNOWN'});
  expect(api.calls.filter(action=>action==='schedule')).toHaveLength(1);expect(api.calls).not.toContain('dispatch');
  expect(getPendingAnfSubmission(scope)).toMatchObject({key:initial.key,scheduled_for:initial.scheduled_for,phase:'SCHEDULE_PENDING'});
});
it.each([{scheduled_for:'2035-01-02T02:30:00Z'},{schedule_id:undefined},{scheduled_for:undefined},{schedule_status:'SCHEDULED',state:'QUEUED',schedule_id:undefined}])('拒绝错时间或无可信计划的执行回读：%j',async delta=>{
  const f=file(),api=await server(f),initial=await startAnfSubmission(scope,f,parameters,'2035-01-02T01:30:00Z');
  api.controls.lose='schedule';await expect(resumeAnfSubmission(scope,f,signal(),initial.key)).rejects.toThrow();
  api.controls.delta=delta;await expect(resumeAnfSubmission(scope,f,signal(),initial.key)).rejects.toThrow();
  expect(api.calls.filter(action=>action==='schedule')).toHaveLength(1);expect(api.calls).not.toContain('dispatch');
});

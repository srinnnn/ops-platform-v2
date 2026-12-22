import * as checks from './anfPreflight';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {webcrypto} from 'node:crypto';
import {createElement} from 'react';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import AnfReviewPreparation from '../workspace/AnfReviewPreparation';
import * as metadata from './anfReviewMetadata';
import {anfCanonical, anfMaxOriginalBytes, describeAnfFile, type AnfScope} from './anfReview';
import {prepareAnfTaskMetadata,readAnfTaskMetadata} from './anfReviewMetadata';
import {reconcileAnfSubmission, archiveCompletedAnfSubmission, findAnfSubmissionForTask, getPendingAnfSubmission, resumeAnfSubmission, startAnfSubmission,correctRejectedAnfSchedule} from './anfReviewSubmission';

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
afterEach(() => {cleanup(); vi.useRealTimers(); localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks();});

async function server(f: File) {
  const source = await describeAnfFile(f), calls: string[] = [];
  let row: Record<string, any> | null = null;
  const controls = {lose: '', forbid: '', lookup: 'FOUND', rejectSchedule:false, delta: {} as Record<string, unknown>};
  const fetcher = vi.fn(async (url: string, options: RequestInit) => {
    const method = options.method ?? 'GET', path = new URL(url, 'https://portal.test').pathname;
    if(method==='GET' && path==='/api/core/v1/operations')return answer({items:[],next_cursor:null});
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
  api.controls.lose='create';
  await expect(resumeAnfSubmission(scope,original,signal(),journal.key)).rejects.toMatchObject({outcome:'UNKNOWN'});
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
  fireEvent.change(await screen.findByLabelText('Excel 原表'),{target:{files:[original]}});
  await waitFor(()=>expect((screen.getByRole('button',{name:'核对并继续原任务'}) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button',{name:'核对并继续原任务'}));
  await waitFor(()=>expect(uploadSignal).toBeDefined());
  view.rerender(createElement(AnfReviewPreparation,{...props,suspended:true}));
  expect(uploadSignal!.aborted).toBe(false);
  if(outcome==='unmount'){
    view.unmount();
    expect(uploadSignal!.aborted).toBe(true);
  }
  await act(async()=>finishUpload());
  expect(api.calls).toEqual(['create','lookup','read','upload']);
  expect(confirm).not.toHaveBeenCalled();
  expect(getPendingAnfSubmission(scope)?.attempted).toMatchObject({upload:true,dispatch:false});
  if(outcome==='unmount'){
    // The server accepted the body even though the original caller left before the receipt.
    const recovered=await resumeAnfSubmission(scope,original,signal(),journal.key);
    expect(recovered.task_id).toBe('task-1');
    expect(api.calls).toEqual(['create','lookup','read','upload','lookup','read','dispatch']);
    return;
  }
  if(outcome==='scope-change'){
    await act(async()=>view.rerender(createElement(AnfReviewPreparation,{...props,suspended:true,scope:{...scope,employee_id:'other'}})));
    expect(uploadSignal!.aborted).toBe(true);
    expect(api.calls).toEqual(['create','lookup','read','upload']);
    expect(confirm).not.toHaveBeenCalled();
    return;
  }
  view.rerender(createElement(AnfReviewPreparation,props));
  await waitFor(()=>expect(confirm).toHaveBeenCalledTimes(1));
  expect(api.calls.filter(c=>c!=='read')).toEqual(['create','lookup','upload',outcome]);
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

async function browserDispatch(scheduled=false,taskId='browser-task') {
  const f=file(), source=await describeAnfFile(f);
  const prep={key:crypto.randomUUID(),employee_id:scope.employee_id,task_id:taskId,original_state:'VERIFIED' as const};
  localStorage.setItem('ops-anf-workbook:'+anfCanonical(scope),JSON.stringify({scope,file:source,key:prep.key,attempted:true,preparation:prep}));
  const view={brand_id:scope.brand_id,application_id:scope.application_id,shop_id:scope.shop_id,brand:'ANF' as const};
  const due=scheduled?'2035-01-02T02:00:00.000Z':undefined;
  const journal=await startAnfSubmission(scope,f,parameters,due,{scope:view,standard_sha256:source.sha256,
    file_name:f.name,file_size:f.size,preparation:prep,preview_sha256:'b'.repeat(64),additive_checked:false,sheets:[]},'browser');
  await prepareAnfTaskMetadata(scope,journal.key,'活动复查');
  const prepared={...scope,...view,task_id:prep.task_id,parameters,standard_sha256:source.sha256,tool:'anf',operation:'activity_review',
    execution_contract:'af-hco-review-v1',pilot:1,execution_device:'browser',revision:2,state:'PREPARED',
    file_archive:{state:'PENDING',inputs:{state:'VERIFIED',files:[{...source,object_id:'original',role:'frozen_plan_source',
      mime:'application/octet-stream',operation_id:'file-op',file_id:'original-file'}]},output:{state:'NOT_STAGED',files:[]}}};
  const pending={...prepared,revision:3,...(scheduled?{state:'UNKNOWN',scheduled_for:due}:{dispatch_issued_at:'2026-12-17T12:27:35Z'})};
  const issued={...pending,revision:4,execution_id:'original-execution',state:scheduled?'SCHEDULED':'QUEUED',
    ...(scheduled?{schedule_id:'original-schedule',schedule_status:'SCHEDULED'}:{})};
  const writes:string[]=[],reads:string[]=[];
  const control={
    post:async (_signal:AbortSignal):Promise<Response>=>{throw new Error('回包丢失');},
    lookup:()=>answer({status:'FOUND',scope:view,task:pending}),
    read:(_signal:AbortSignal):Response|Promise<Response>=>answer(pending),
  };
  vi.stubGlobal('fetch',async(url:string,options:RequestInit)=>{
    const path=new URL(url,'https://portal.test');
    const action=path.pathname.split('/').at(-1)!;
    if(options.method==='POST'){
      writes.push(action);
      if(action==='freeze')return answer(prepared);
      return control.post(options.signal!);
    }
    reads.push(action);
    if(action==='task-preparations'){
      if(path.searchParams.get('idempotency_key')!==prep.key)return answer({},400);
      return control.lookup();
    }
    return action===prep.task_id?control.read(options.signal!):answer({},404);
  });
  return {control,writes,reads,prepared,pending,issued,journal,run:(s=signal())=>resumeAnfSubmission(scope,f,s,journal.key)};
}

it.each(['立即','定时'])('浏览器%s提交中断后按原键查回晚到的执行号，保持原执行方式',async mode=>{
  const test=await browserDispatch(mode==='定时');
  vi.useFakeTimers();
  const result=test.run();
  await vi.advanceTimersByTimeAsync(10500);
  expect(test.reads[0]).toBe('task-preparations');
  expect(test.reads.slice(1)).toEqual(Array(5).fill('browser-task'));
  test.control.read=()=>answer(test.issued);
  await vi.advanceTimersByTimeAsync(3500);
  expect(await result).toEqual(copy(test.issued));
  expect(test.writes).toEqual(['freeze',mode==='定时'?'schedule':'dispatch']);
  expect(getPendingAnfSubmission(scope)).toMatchObject({phase:'COMPLETE',key:test.journal.key,execution_id:test.issued.execution_id});
  // 让各个 fetch 自带的 60 秒超时信号到期，确认之后没有额外查询。
  await vi.advanceTimersByTimeAsync(60000);
  expect(test.reads).toHaveLength(7);
  expect(vi.getTimerCount()).toBe(0);
});

it('浏览器核权时先停止派发请求，同一任务恢复后只读等待，不重复派发',async()=>{
  const test=await browserDispatch();
  const refresh=new AbortController();
  test.control.post=async()=>{refresh.abort();throw new Error('核权中断');};
  await expect(test.run(refresh.signal)).rejects.toBeTruthy();
  expect(test.reads).toEqual([]);
  vi.useFakeTimers();
  const result=test.run();
  await vi.advanceTimersByTimeAsync(0);
  expect(test.reads).toEqual(['task-preparations','browser-task']);
  test.control.read=()=>answer(test.issued);
  await vi.advanceTimersByTimeAsync(1000);
  expect((await result).execution_id).toBe(test.issued.execution_id);
  expect(test.writes).toEqual(['freeze','dispatch']);
});

it.each(['CANCELLED','FAILED','COMPLETED'])('有执行号的浏览器原任务已结束，返回实际状态 %s，归档后允许用同一原表发起新复查',async state=>{
  const first=await browserDispatch();
  first.control.read=()=>answer({...first.issued,state});
  const result=await first.run();
  expect(result.state).toBe(state);
  expect(first.writes).toEqual(['freeze','dispatch']);
  await archiveCompletedAnfSubmission(scope,{key:first.journal.key,task_id:result.task_id,execution_id:result.execution_id!});
  const next=await browserDispatch(false,'other-task');
  expect(next.journal.file).toEqual(first.journal.file);
  expect(next.journal.key).not.toBe(first.journal.key);
  next.control.post=async()=>answer({...next.issued,execution_id:'new-execution'});
  expect(await next.run()).toMatchObject({task_id:'other-task',execution_id:'new-execution'});
  expect(next.writes).toEqual(['freeze','dispatch']);
});

it('排期回包丢失后查到明确未生效，交给原任务修正时间，不转成立即派发',async()=>{
  const test=await browserDispatch(true);
  const rejection={due_at:test.journal.scheduled_for,outcome:'NOT_APPLIED',code:'REVIEW_SCHEDULE_OUTSIDE_BINDING'};
  test.control.read=()=>answer({...test.pending,state:'PREPARED',schedule_rejection:rejection});
  expect((await test.run()).schedule_rejection).toEqual(rejection);
  expect(test.writes).toEqual(['freeze','schedule']);
  expect(getPendingAnfSubmission(scope)).toMatchObject({phase:'SCHEDULE_PENDING',attempted:{schedule:true,dispatch:false}});
});

it('定时回执持续未知只保留原排期，不重新排期，也不派发',async()=>{
  const test=await browserDispatch(true);
  vi.useFakeTimers();
  const done=expect(test.run()).rejects.toThrow(/结果待确认/);
  await vi.advanceTimersByTimeAsync(21000);
  await done;
  expect(test.writes).toEqual(['freeze','schedule']);
  expect(test.reads).toHaveLength(8);
  expect(getPendingAnfSubmission(scope)).toMatchObject({phase:'SCHEDULE_PENDING',scheduled_for:test.journal.scheduled_for});
});

it.each([undefined,'2035-01-02T02:01:00Z'])('未确认同一排期的未知状态不会继续核对 %s',async scheduled_for=>{
  const test=await browserDispatch(true);
  test.control.read=()=>answer({...test.pending,scheduled_for});
  await expect(test.run()).rejects.toThrow();
  expect(test.reads).toEqual(['task-preparations','browser-task']);
  expect(test.writes).toEqual(['freeze','schedule']);
});

it('浏览器派发请求明确失权后不自动核对和继续',async()=>{
  const test=await browserDispatch();
  test.control.post=async()=>answer({detail:'PERMISSION_DENIED'},403);
  await expect(test.run()).rejects.toMatchObject({status:403});
  expect(test.reads).toEqual([]);
  expect(test.writes).toEqual(['freeze','dispatch']);
});

it.each(['一直未写回','读取超时','断网'])('浏览器提交后%s会结束等待，保留原任务供后续只读核对',async issue=>{
  const test=await browserDispatch();
  vi.useFakeTimers();
  if(issue==='读取超时')test.control.read=s=>new Promise<Response>((_,reject)=>s.addEventListener('abort',()=>reject(s.reason),{once:true}));
  if(issue==='断网')test.control.lookup=()=>{throw new Error('网络中断');};
  const pending=expect(test.run()).rejects.toThrow(/结果待确认.*核对并继续原任务/);
  await vi.advanceTimersByTimeAsync(20000);
  await pending;
  expect(test.reads.length).toBeLessThanOrEqual(8);
  expect(getPendingAnfSubmission(scope)).toMatchObject({key:test.journal.key,phase:'DISPATCH_PENDING',attempted:{dispatch:true}});
  test.control.lookup=()=>answer({status:'FOUND',scope:{...scope,brand:'ANF'},task:test.issued});
  test.control.read=()=>answer(test.issued);
  expect((await test.run()).execution_id).toBe(test.issued.execution_id);
  expect(test.writes).toEqual(['freeze','dispatch']);
});

it.each(['失权','员工变化','执行设备变化','原表变化','操作取消','其他页签替换','任务取消','任务失败','版本回退'])('等待浏览器执行号期间遇到%s立即停止，不再派发',async issue=>{
  const test=await browserDispatch(),controller=new AbortController();
  vi.useFakeTimers();
  const stopped=expect(test.run(controller.signal)).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(0);
  if(issue==='操作取消')controller.abort();
  if(issue==='其他页签替换')localStorage.removeItem(key());
  const delta=issue==='员工变化'?{employee_id:'other'}:issue==='执行设备变化'?{execution_device:undefined}:
    issue==='原表变化'?{standard_sha256:'a'.repeat(64)}:issue==='版本回退'?{revision:2}:{};
  test.control.read=()=>issue==='失权'?answer({},403):issue==='任务取消'||issue==='任务失败'?
    answer({...test.pending,state:issue==='任务取消'?'CANCELLED':'FAILED'}):answer({...test.issued,...delta});
  await vi.advanceTimersByTimeAsync(1000);
  await stopped;
  await vi.advanceTimersByTimeAsync(60000);
  expect(test.reads).toHaveLength(['操作取消','其他页签替换'].includes(issue)?2:3);
  expect(vi.getTimerCount()).toBe(0);
  expect(test.writes).toEqual(['freeze','dispatch']);
});

it('建单页关闭后从中台查回完整登记，保留原单并释放原表，不重发',async()=>{
  const test=await browserDispatch();
  const issued={...test.issued,browser_handoff:'registered'};
  test.control.post=async()=>answer(issued);
  await test.run();
  test.control.lookup=()=>answer({status:'FOUND',scope:{brand:'ANF',brand_id:scope.brand_id,shop_id:scope.shop_id,application_id:scope.application_id},task:issued});
  test.control.read=()=>answer(issued);
  expect(await reconcileAnfSubmission(scope,signal())).toBe('clear');
  expect(getPendingAnfSubmission(scope)).toBeNull();
  expect(test.writes).toEqual(['freeze','dispatch']);
});

it('原单登记中断后查回同一份已绑定设置，才可从原入口核对相同执行',async()=>{
  const test=await browserDispatch();
  const cancelled=new AbortController();
  test.control.post=async()=>{cancelled.abort();throw new Error('中断');};
  await expect(test.run(cancelled.signal)).rejects.toBeTruthy();
  const pending={...test.pending,browser_handoff:'pending',dispatch_issued_at:new Date().toISOString()};
  test.control.lookup=()=>answer({status:'FOUND',scope:{brand:'ANF',brand_id:scope.brand_id,shop_id:scope.shop_id,application_id:scope.application_id},task:pending});
  test.control.read=()=>answer(pending);
  test.control.post=async()=>answer({...test.issued,browser_handoff:'registered'});
  expect((await test.run()).execution_id).toBe(test.issued.execution_id);
  expect(test.writes).toEqual(['freeze','dispatch','dispatch']);
});

it.each(['SCHEDULED','DISPATCHED'])('定时单已有执行号而插件未登记，原入口按同一计划恢复 %s',async status=>{
  const test=await browserDispatch(true),cancel=new AbortController();
  test.control.post=async()=>{cancel.abort();throw new Error('中断');};
  await expect(test.run(cancel.signal)).rejects.toBeTruthy();
  const pending={...test.issued,browser_handoff:'pending',dispatch_issued_at:new Date().toISOString(),
    schedule_status:status,state:status==='DISPATCHED'?'QUEUED':'SCHEDULED'};
  test.control.lookup=()=>answer({status:'FOUND',scope:{brand:'ANF',brand_id:scope.brand_id,shop_id:scope.shop_id,application_id:scope.application_id},task:pending});
  test.control.read=()=>answer(pending);
  test.control.post=async()=>answer({...pending,browser_handoff:'registered'});
  expect((await test.run()).browser_handoff).toBe('registered');
  expect(test.writes).toEqual(['freeze','schedule','schedule']);
});

it.each([true,false])('登记超时且本机没有执行号，须同一原单两次核实已过期才归档 %s',async match=>{
  const test=await browserDispatch(),cancel=new AbortController();
  test.control.post=async()=>{cancel.abort();throw new Error('中断');};
  await expect(test.run(cancel.signal)).rejects.toBeTruthy();
  const expired={...test.pending,browser_handoff:'expired',state:'UNKNOWN'};
  test.control.lookup=()=>answer({status:'FOUND',scope:{brand:'ANF',brand_id:scope.brand_id,shop_id:scope.shop_id,application_id:scope.application_id},task:expired});
  test.control.read=()=>answer(match?expired:test.pending);
  expect(await reconcileAnfSubmission(scope,signal())).toBe(match?'clear':'unknown');
  expect(Boolean(getPendingAnfSubmission(scope))).toBe(!match);
  expect(test.writes).toEqual(['freeze','dispatch']);
});

it.each([true,false])('冻结后派发未到达，原件及未派发回执一致时重新核对品牌 %s',async allow=>{
  const test=await browserDispatch(),cancel=new AbortController();
  test.control.post=async()=>{cancel.abort();throw new Error('中断');};
  await expect(test.run(cancel.signal)).rejects.toBeTruthy();
  const initial=test.prepared;
  test.control.lookup=()=>answer({status:'FOUND',scope:{brand:'ANF',brand_id:scope.brand_id,shop_id:scope.shop_id,application_id:scope.application_id},task:initial});
  test.control.read=()=>answer({...initial,browser_handoff:'unsubmitted'});
  const check=vi.spyOn(checks,'verifyActivity').mockImplementation(async()=>{if(!allow)throw new Error('活动品牌不符');});
  test.control.post=async()=>answer({...test.issued,browser_handoff:'registered'});
  try{
    if(allow) expect((await test.run()).browser_handoff).toBe('registered');
    else await expect(test.run()).rejects.toThrow('活动品牌不符');
    expect(check).toHaveBeenCalledOnce();
    expect(test.writes).toEqual(allow?['freeze','dispatch','dispatch']:['freeze','dispatch']);
  }finally{check.mockRestore();}
});

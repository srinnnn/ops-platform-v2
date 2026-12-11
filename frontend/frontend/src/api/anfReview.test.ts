import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {createHash, webcrypto} from 'node:crypto';
import {createAnfTask, describeAnfFile, dispatchAnfTask, filterAnfWorkbook, inspectAnfWorkbook, lookupAnfPreparation,
  normalizeAnfParameters, normalizeAnfSchedule, previewAnfWorkbook, readAnfTask, scheduleAnfTask, uploadAnfOriginal, type AnfScope} from './anfReview';
import {isAnfReviewPreset} from '../workspace/workflowTemplate';

const scope: AnfScope = {employee_id: 'employee', brand_id: 'e4df136a99874a164cf5910e8f8921c9', application_id: 'p4-anf-hco-review', shop_id: 'ANF-shop'};
const parameters = {activity_id: 'P123', sheets: ['current'], filters: [], product_source: 'DATA_QUERY' as const};
const signal = () => new AbortController().signal;
function file() {const f = new File(['synthetic'], 'plan.xlsx'); Object.defineProperty(f, 'arrayBuffer', {value: async () => new TextEncoder().encode('synthetic').buffer}); return f;}
const task = () => ({...scope, task_id: 'task-1', tool: 'anf', operation: 'activity_review', brand: 'ANF', pilot: 1, execution_contract: 'af-hco-review-v1',
  standard_sha256: 'a'.repeat(64), parameters, state: 'AWAITING_ORIGINAL', revision: 1,
  file_archive: {state: 'PENDING', inputs: {state: 'NOT_STAGED', files: []}, output: {state: 'NOT_STAGED', files: []}}});
async function meta(f: File) {return {scope: {brand_id: scope.brand_id, application_id: scope.application_id, shop_id: scope.shop_id, brand: 'ANF'},
  standard_sha256: (await describeAnfFile(f)).sha256, file_name: f.name, file_size: f.size};}
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json'}});

it('preserves a fifteen MiB original for inspection and rejects files above twenty MiB before requests', async () => {
  const bytes = new Uint8Array(15 * 1024 ** 2), original = new File([bytes], 'original.xlsx');
  Object.defineProperty(original, 'arrayBuffer', {value: async () => bytes.buffer});
  const details = await describeAnfFile(original);
  expect(details.size).toBe(bytes.length);
  expect(details.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  const fetcher = vi.fn().mockResolvedValue(answer({...await meta(original), sheets: [{name: 'current', valid: true,
    fields: {brand: 0, flag: 11, code: 2}, headers: [{index: 11, label: 'Price Flag-10.15', letter: 'L'}],
    estimated_rows: 21000, error: null, price_flag_options: [{value: 'RL', count: 1}]}]}));
  vi.stubGlobal('fetch', fetcher);
  await inspectAnfWorkbook(scope, original, signal());
  expect(fetcher.mock.calls[0][1].body.get('file')).toBe(original);
  const tooLarge = new File([new Uint8Array(20 * 1024 ** 2 + 1)], 'too-large.xlsx');
  await expect(inspectAnfWorkbook(scope, tooLarge, signal())).rejects.toMatchObject({code: 'VALIDATION_ERROR'});
  expect(fetcher).toHaveBeenCalledTimes(1);
});
beforeEach(() => {vi.stubGlobal('crypto', webcrypto); vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-ops-core-csrf=synthetic-csrf');});
afterEach(() => {vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();});

it('accepts seven sheets with wrapped Excel headers and preserves original bytes, indexes and template compatibility',async()=>{
  const f=file(), metadata=await meta(f), wrapped='商品\n 参考', sheets=Array.from({length:7},(_,index)=>({
    name:'sheet-'+index,valid:true,fields:{brand:0,flag:11,code:2},error:null,estimated_rows:2,
    headers:Array.from({length:19},(_,column)=>({index:column,label:column===3?wrapped:'column-'+column,letter:String.fromCharCode(65+column)})),
    price_flag_options:index===6?[]:[{value:'RL',count:1}],
  }));
  const fetcher=vi.fn().mockResolvedValue(answer({...metadata,sheets}));vi.stubGlobal('fetch',fetcher);
  const result=await inspectAnfWorkbook(scope,f,signal());
  expect(result.sheets).toHaveLength(7);
  expect(result.sheets[0].headers[3]).toEqual({index:3,label:wrapped,letter:'D'});
  expect(result.sheets[6].price_flag_options).toEqual([]);
  expect(sheets[0].headers[3].label).toBe(wrapped);
  expect(fetcher.mock.calls[0][1].body.get('file')).toBe(f);
  expect(isAnfReviewPreset({kind:'af-hco-review',schema_version:1,parameters:{activity_id:'P123',sheets:['sheet-0'],product_source:'DATA_QUERY',
    filters:[{sheet_name:'sheet-0',price_flags:['RL'],columns:[{column_index:3,values:['s:test']}]}]},
    column_headers:[{sheet_name:'sheet-0',column_index:3,label:result.sheets[0].headers[3].label}]})).toBe(true);
});
it('preserves original wrapped-header captions and selection keys in cascading filters and preview',async()=>{
  const f=file(), metadata=await meta(f), filters=[{sheet_name:'current',price_flags:['RL'],columns:[{column_index:3,values:['s:test']}]}];
  const fetcher=vi.fn().mockResolvedValueOnce(answer({...metadata,sheet_name:'current',column_index:3,header:'商品\r\n 参考',values:[{key:'s:test',label:'test',count:1}]}))
    .mockResolvedValueOnce(answer({...metadata,additive_checked:false,sheets:[{sheet_name:'current',data_rows:2,matched_rows:1,unique_count:1,
      price_flags:['RL'],applied_filters:[{column_index:3,header:'商品\t参考',values:[{key:'s:test',label:'test'}]}],is_baseline:false}]}));
  vi.stubGlobal('fetch',fetcher);
  expect((await filterAnfWorkbook(scope,f,{sheet_name:'current',column_index:3,price_flags:['RL'],columns:[]},signal())).header).toBe('商品\r\n 参考');
  expect((await previewAnfWorkbook(scope,f,{sheets:['current'],filters,product_source:'DATA_QUERY'},signal())).sheets[0].applied_filters[0].header).toBe('商品\t参考');
  expect(JSON.parse(fetcher.mock.calls[1][1].body.get('selection')).filters).toEqual(filters);
});
it.each(['\u0000','\u001b','\u007f'])('still rejects unsafe header controls %j',async control=>{
  const f=file();vi.stubGlobal('fetch',vi.fn().mockResolvedValue(answer({...await meta(f),sheets:[{name:'current',valid:true,fields:{brand:0,flag:1,code:2},
    headers:[{index:0,label:'column'+control,letter:'A'}],estimated_rows:1,error:null,price_flag_options:[{value:'RL',count:1}]}]})));
  await expect(inspectAnfWorkbook(scope,f,signal())).rejects.toMatchObject({code:'INVALID_RESPONSE'});
});

function delayedResponse(body: unknown, delay: number) {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(milliseconds => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), milliseconds);
    return controller.signal;
  });
  const fetcher = vi.fn((_url: string, options: RequestInit) => new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => resolve(answer(body)), delay);
    options.signal!.addEventListener('abort', () => {clearTimeout(timer); reject(options.signal!.reason);}, {once: true});
  }));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}
it('finishes a slow workbook inspection and original upload without retrying or aborting at sixty seconds', async () => {
  const f = file(), metadata = await meta(f);
  vi.useFakeTimers();
  const sheets = [{name: 'current', valid: true, fields: {brand: 0, flag: 1, code: 2},
    headers: [{index: 0, label: 'Brand', letter: 'A'}], estimated_rows: 1, error: null, price_flag_options: [{value: 'RL', count: 1}]}];
  const fetcher = delayedResponse({...metadata, sheets}, 75000);
  const inspection = inspectAnfWorkbook(scope, f, signal());
  const assertion = expect(inspection).resolves.toMatchObject({sheets});
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(75000);
  await assertion;
  expect(fetcher).toHaveBeenCalledTimes(1);
  fetcher.mockImplementation((_url, options) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(answer(task())), 75000);
    options.signal!.addEventListener('abort', () => {clearTimeout(timer); reject(options.signal!.reason);}, {once: true});
  }));
  const upload = expect(uploadAnfOriginal(scope, 'task-1', f, signal())).resolves.toMatchObject({task_id: 'task-1'});
  await vi.advanceTimersByTimeAsync(75000);
  await upload;
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it.each(['inspection', 'original', 'dispatch'] as const)('bounds slow %s requests and preserves uncertainty only for writes', async operation => {
  const f = file();
  vi.useFakeTimers();
  const fetcher = delayedResponse({}, 200000);
  const pending = operation === 'inspection' ? inspectAnfWorkbook(scope, f, signal())
    : operation === 'original' ? uploadAnfOriginal(scope, 'task-1', f, signal()) : dispatchAnfTask(scope, 'task-1', signal());
  const assertion = expect(pending).rejects.toMatchObject({code: 'NETWORK_UNAVAILABLE', outcome: operation === 'inspection' ? 'NOT_APPLIED' : 'UNKNOWN'});
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(operation === 'dispatch' ? 60000 : 180000);
  await assertion;
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it('cancels stateless inspection without reporting an unknown write or retrying', async () => {
  const f = file();
  vi.useFakeTimers();
  const fetcher = delayedResponse({}, 75000), controller = new AbortController();
  const assertion = expect(inspectAnfWorkbook(scope, f, controller.signal)).rejects.toMatchObject({name: 'AbortError'});
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(1000);
  controller.abort();
  await assertion;
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('sends fixed same-origin scope query, multipart file+selection and CSRF without an employee identity header', async () => {
  const f = file(), data = {...await meta(f), sheets: [{name: 'current', valid: true, fields: {brand: 0, flag: 1, code: 2},
    headers: [{index: 0, label: 'Brand', letter: 'A'}], estimated_rows: 1, error: null, price_flag_options: [{value: 'RL', count: 1}]}]};
  const fetcher = vi.fn().mockResolvedValue(answer(data)); vi.stubGlobal('fetch', fetcher);
  expect(await inspectAnfWorkbook(scope, f, signal())).toEqual(data);
  const [url, options] = fetcher.mock.calls[0]; const parsed = new URL(url, 'https://portal.test');
  expect(parsed.pathname).toBe('/api/p4/v1/anf/workbook-inspections');
  expect(Object.fromEntries(parsed.searchParams)).toEqual({brand_id: scope.brand_id, application_id: scope.application_id, shop_id: scope.shop_id});
  expect([...options.body.keys()]).toEqual(['file', 'selection']); expect(options.body.get('selection')).toBe('{}');
  expect(options.headers.get('X-CSRF-Token')).toBe('synthetic-csrf'); expect(options.headers.has('Content-Type')).toBe(false);
  expect(options.credentials).toBe('same-origin'); expect(options.redirect).toBe('error'); expect(options.cache).toBe('no-store');
});
it.each([{brand_id: 'bape'}, {application_id: 'other'}, {employee_id: ''}, {shop_id: ''}, {unexpected: true}])('rejects invalid scope before requests: %j', async delta => {
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  await expect(inspectAnfWorkbook({...scope, ...delta} as AnfScope, file(), signal())).rejects.toThrow(); expect(fetcher).not.toHaveBeenCalled();
});
it.each([{standard_sha256: 'b'.repeat(64)}, {file_size: 999}, {file_name: 'other.xlsx'}, {scope: {...scope, brand: 'HCO'}}])('rejects changed workbook response metadata: %j', async delta => {
  const f = file(); vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer({...await meta(f), sheets: [], ...delta})));
  await expect(inspectAnfWorkbook(scope, f, signal())).rejects.toMatchObject({code: 'INVALID_RESPONSE'});
});
it('retains invalid sheets for correction and accepts exact cascading typed filter values', async () => {
  const f = file(), m = await meta(f), fetcher = vi.fn().mockResolvedValueOnce(answer({...m, sheets: [{name: 'bad', valid: false, fields: {}, headers: [], estimated_rows: null, error: '缺少表头', price_flag_options: []}]}))
    .mockResolvedValueOnce(answer({...m, sheet_name: 'current', column_index: 3, header: '分组', values: [{key: 's:test', label: 'test', count: 1}]}));
  vi.stubGlobal('fetch', fetcher); expect((await inspectAnfWorkbook(scope, f, signal())).sheets[0].valid).toBe(false);
  expect((await filterAnfWorkbook(scope, f, {sheet_name: 'current', column_index: 3, price_flags: ['RL'], columns: []}, signal())).values[0].key).toBe('s:test');
  expect(JSON.parse(fetcher.mock.calls[1][1].body.get('selection'))).toEqual({sheet_name: 'current', column_index: 3, price_flags: ['RL'], columns: []});
});
it('verifies baseline, real flags and every returned filter in preview without sending a task or product-source field', async () => {
  const f = file(), m = await meta(f); const selection = {...parameters, baseline_sheet: 'before', filters: [{sheet_name: 'current', price_flags: ['FP'], columns: [{column_index: 3, values: ['s:test']}]}]};
  const data = {...m, additive_checked: true, sheets: [
    {sheet_name: 'current', data_rows: 3, matched_rows: 2, unique_count: 1, price_flags: ['FP'], applied_filters: [{column_index: 3, header: '分组', values: [{key: 's:test', label: 'test'}]}], is_baseline: false},
    {sheet_name: 'before', data_rows: 1, matched_rows: 1, unique_count: 1, price_flags: ['RL'], applied_filters: [], is_baseline: true}]};
  const fetcher = vi.fn().mockImplementation(() => answer(data)); vi.stubGlobal('fetch', fetcher);
  expect(await previewAnfWorkbook(scope, f, selection, signal())).toEqual(data);
  expect(Object.keys(JSON.parse(fetcher.mock.calls[0][1].body.get('selection'))).sort()).toEqual(['baseline_sheet', 'filters', 'sheets']);
  data.sheets[0].applied_filters = []; await expect(previewAnfWorkbook(scope, f, selection, signal())).rejects.toThrow();
});
it.each([{baseline_sheet: 'current'}, {sheets: ['current', 'current']}, {plannedTime: '2030-01-01'}, {filters: [{sheet_name: 'other', price_flags: ['RL'], columns: []}]}, {product_source: 'SCRIPT'}])('refuses invalid or secretly scheduled selection: %j', delta => {
  expect(() => normalizeAnfParameters({...parameters, ...delta} as never)).toThrow();
});
it.each([{employee_id: 'other'}, {shop_id: 'other'}, {task_id: 'other'}, {execution_contract: undefined}, {brand: 'HCO'}, {revision: -1}])('rejects task identity/history mismatch: %j', async delta => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer({...task(), ...delta})));
  await expect(readAnfTask(scope, 'task-1', signal())).rejects.toMatchObject({code: 'INVALID_RESPONSE'});
});
it('uses original creation key, original bytes+filename and existing dispatch endpoint', async () => {
  const f = file(), fetcher = vi.fn().mockImplementation(() => answer(task())); vi.stubGlobal('fetch', fetcher);
  const body = {brand_id: scope.brand_id, application_id: scope.application_id, shop_id: scope.shop_id, tool: 'anf' as const, operation: 'activity_review' as const, standard_sha256: 'a'.repeat(64), parameters};
  await createAnfTask(scope, body, 'same-key', signal()); await uploadAnfOriginal(scope, 'task-1', f, signal()); await dispatchAnfTask(scope, 'task-1', signal());
  expect(fetcher.mock.calls[0][1].headers.get('Idempotency-Key')).toBe('same-key');
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual(body);
  expect(fetcher.mock.calls[1][1].body).toBe(f); expect(fetcher.mock.calls[1][1].headers.get('X-P4-Filename')).toBe('plan.xlsx');
  expect(fetcher.mock.calls[2][0]).toBe('/api/p4/v1/tasks/task-1/dispatch');
});
it('lookup distinguishes only explicit NOT_FOUND and validates FOUND task owner', async () => {
  const m = await meta(file()), fetcher = vi.fn().mockResolvedValueOnce(answer({status: 'NOT_FOUND', scope: m.scope, task: null}))
    .mockResolvedValueOnce(answer({status: 'FOUND', scope: m.scope, task: task()})).mockResolvedValueOnce(answer({status: 'NOT_FOUND', scope: m.scope}));
  vi.stubGlobal('fetch', fetcher);
  expect(await lookupAnfPreparation(scope, 'same-key', signal())).toBeNull(); expect((await lookupAnfPreparation(scope, 'same-key', signal()))?.task_id).toBe('task-1');
  await expect(lookupAnfPreparation(scope, 'same-key', signal())).rejects.toThrow();
  expect(fetcher.mock.calls.every(([url, options]) => url.includes('idempotency_key=same-key') && options.method === 'GET')).toBe(true);
});
it('does not send writes without CSRF and preserves uncertain write outcomes', async () => {
  const fetcher = vi.fn().mockRejectedValue(new Error('offline')); vi.stubGlobal('fetch', fetcher);
  vi.spyOn(document, 'cookie', 'get').mockReturnValue('');
  await expect(dispatchAnfTask(scope, 'task-1', signal())).rejects.toMatchObject({code: 'CSRF_FAILED'}); expect(fetcher).not.toHaveBeenCalled();
  vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-ops-core-csrf=x');
  await expect(dispatchAnfTask(scope, 'task-1', signal())).rejects.toMatchObject({outcome: 'UNKNOWN'});
  fetcher.mockResolvedValue(answer({...task(), employee_id: 'other'}));
  await expect(dispatchAnfTask(scope, 'task-1', signal())).rejects.toMatchObject({code: 'INVALID_RESPONSE', outcome: 'UNKNOWN'});
});
it('reports permission denial, safe workbook constraints and invalid JSON without success', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(answer({detail: 'DENIED'}, 403))
    .mockResolvedValueOnce(answer({detail: {code: 'INVALID_WORKBOOK', message: '累计基准必须为另一个工作表'}}, 422))
    .mockResolvedValueOnce(new Response('bad', {status: 200})); vi.stubGlobal('fetch', fetcher);
  await expect(inspectAnfWorkbook(scope, file(), signal())).rejects.toMatchObject({status: 403});
  await expect(inspectAnfWorkbook(scope, file(), signal())).rejects.toThrow('累计基准必须为另一个工作表');
  await expect(readAnfTask(scope, 'task-1', signal())).rejects.toMatchObject({code: 'INVALID_RESPONSE'});
});
it('排期请求只包含明确带时区的执行时间，核对同一时刻的Core返回',async()=>{
  const row={...task(),execution_id:'execution-1',schedule_id:'schedule-1',state:'SCHEDULED',schedule_status:'SCHEDULED',scheduled_for:'2035-01-02T02:00:00+00:00'};
  const fetcher=vi.fn().mockResolvedValue(answer(row));vi.stubGlobal('fetch',fetcher);
  expect((await scheduleAnfTask(scope,'task-1','2035-01-02T10:00:00+08:00',signal())).schedule_id).toBe('schedule-1');
  expect(fetcher.mock.calls[0][0]).toBe('/api/p4/v1/tasks/task-1/schedule');
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({due_at:'2035-01-02T02:00:00.000Z'});
  expect(normalizeAnfSchedule('2035-01-02T02:00:00.123000+00:00')).toBe('2035-01-02T02:00:00.123Z');
});
it.each([{outcome:'UNKNOWN'},{due_at:'2035-01-03T02:00:00Z'},{code:'PRIVATE_ERROR'},{token:'secret'}])('拒绝损坏或错绑的原排期未应用证明：%j',async change=>{
  const row={...task(),state:'PREPARED',scheduled_for:'2035-01-02T02:00:00Z',schedule_rejection:{outcome:'NOT_APPLIED',due_at:'2035-01-02T02:00:00Z',code:'REVIEW_SCHEDULE_OUTSIDE_BINDING',...change}};
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(answer(row)));
  await expect(readAnfTask(scope,'task-1',signal())).rejects.toMatchObject({code:'INVALID_RESPONSE'});
});
it.each(['2035-01-02T10:00','2035-02-30T10:00:00Z','2035-01-02T24:00:00Z','2035-01-02T10:60:00Z','2035-01-02T10:00:60Z','2035-01-02T10:00:00+24:00','2035-01-02T10:00:00.000001Z'])('拒绝不明确或失真的排期时间：%s',async due=>{
  const fetcher=vi.fn();vi.stubGlobal('fetch',fetcher);
  await expect(scheduleAnfTask(scope,'task-1',due,signal())).rejects.toMatchObject({status:422});expect(fetcher).not.toHaveBeenCalled();
});
it.each([{scheduled_for:'2035-01-02T03:00:00Z'},{schedule_id:undefined},{execution_id:undefined},{schedule_status:'INVALID'}])('排期错绑或未知响应不报成功：%j',async delta=>{
  const row={...task(),execution_id:'execution-1',schedule_id:'schedule-1',state:'SCHEDULED',schedule_status:'SCHEDULED',scheduled_for:'2035-01-02T02:00:00Z',...delta};
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(answer(row)));
  await expect(scheduleAnfTask(scope,'task-1','2035-01-02T02:00:00Z',signal())).rejects.toMatchObject({outcome:'UNKNOWN'});
});

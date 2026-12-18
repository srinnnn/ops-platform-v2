import {afterEach, beforeEach, expect, it, onTestFinished, vi} from 'vitest';
import {createHash, webcrypto} from 'node:crypto';
import {anfCanonical, clearAnfWorkbookPreparation, createAnfTask, describeAnfFile, dispatchAnfTask, filterAnfWorkbook, inspectAnfWorkbook, lookupAnfPreparation, prepareAnfWorkbook,
  normalizeAnfParameters, normalizeAnfSchedule, previewAnfWorkbook, readAnfTask, readAnfWorkbookFreeze, scheduleAnfTask, uploadAnfOriginal, type AnfScope} from './anfReview';
import {isAnfReviewPreset} from '../workspace/workflowTemplate';

const scope: AnfScope = {employee_id: 'employee', brand_id: 'e4df136a99874a164cf5910e8f8921c9', application_id: 'p4-anf-hco-review', shop_id: 'ANF-shop'};
const parameters = {activity_id: 'P123', sheets: ['current'], filters: [], product_source: 'DATA_QUERY' as const};
const signal = () => new AbortController().signal;
function file(content='synthetic', name='plan.xlsx') {
  const f = new File([content], name);
  Object.defineProperty(f, 'arrayBuffer', {value: async () => new TextEncoder().encode(content).buffer});
  return f;
}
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

it('原单查回在响应头返回后遇到核权中断，保留中断原因，正常读取的坏回执仍拦截',async()=>{
  const controller = new AbortController();
  const preparation = {key:'key',task_id:'task-1',employee_id:scope.employee_id,original_state:'VERIFIED' as const,preview_sha256:'b'.repeat(64)};
  const response = answer({});
  vi.spyOn(response,'json').mockImplementationOnce(async()=>{
    controller.abort();
    throw controller.signal.reason;
  });
  const fetcher=vi.fn().mockResolvedValueOnce(response).mockResolvedValueOnce(new Response('broken'));
  vi.stubGlobal('fetch',fetcher);
  await expect(readAnfWorkbookFreeze(scope,preparation,controller.signal)).rejects.toMatchObject({name:'AbortError'});
  await expect(readAnfWorkbookFreeze(scope,preparation,signal())).rejects.toMatchObject({code:'INVALID_RESPONSE',outcome:'NOT_APPLIED'});
  expect(fetcher.mock.calls.map(call=>call[1].method)).toEqual(['GET','GET']);
});

async function originalFixture() {
  localStorage.clear();
  onTestFinished(()=>localStorage.clear());
  vi.stubGlobal('navigator',{locks:{request:async (_key:string,_options:object,run:(lock:object)=>unknown)=>run({})}});
  const source = file(), metadata = await meta(source);
  const sheet = {name:'current',valid:true,fields:{brand:0,flag:1,code:2},error:null,estimated_rows:2,
    headers:[{index:1,letter:'B',label:'Price Flag-12.17'},{index:3,letter:'D',label:'RP/RL'}],
    price_flag_options:[{value:'RL',count:1}]};
  const reference = {task_id:'original',key:'',employee_id:scope.employee_id,original_state:'VERIFIED'};
  const fetcher = vi.fn(async (_url:string,options:RequestInit)=>{
    expect(options.method).toBe('POST');
    expect((options.body as FormData).get('selection')).toBe('{}');
    reference.key=new Headers(options.headers).get('Idempotency-Key')!;
    return answer({...metadata,preparation:reference,sheets:[sheet]});
  });
  vi.stubGlobal('fetch',fetcher);
  return {source,metadata,sheet,fetcher,reference};
}

it('区分首次上传、查回原件及同一草稿补传，已归档原件只查回', async()=>{
  const {source,metadata,sheet,fetcher,reference}=await originalFixture();
  const stages:string[]=[];
  const read=()=>prepareAnfWorkbook(scope,source,signal(),undefined,stage=>stages.push(stage));
  fetcher.mockRejectedValueOnce(new Error('lost'));
  await expect(read()).rejects.toMatchObject({outcome:'UNKNOWN'});
  const key=new Headers(fetcher.mock.calls[0][1].headers).get('Idempotency-Key')!;
  const lookup=(original_state:string)=>{
    const preparation={...reference,key,original_state};
    return answer({status:'FOUND',scope:metadata.scope,preparation,task:null,inspection:{...metadata,sheets:[sheet],preparation}});
  };
  fetcher.mockResolvedValueOnce(lookup('NOT_STAGED'));
  await read();
  fetcher.mockResolvedValueOnce(lookup('VERIFIED'));
  await read();
  expect(stages).toEqual(['local','send','local','lookup','resume','local','lookup']);
  expect(fetcher.mock.calls.map(([,options])=>options.method)).toEqual(['POST','GET','POST','GET']);
  expect(reference.key).toBe(key);
});

it.each([1,2,3,5,1048576])('指定第 %i 行后检查、辅助列、范围都绑定原件和行号，仅上传一次',async header_row=>{
  const {source,metadata,sheet,fetcher}=await originalFixture();
  const {preparation}=await prepareAnfWorkbook(scope,source,signal());
  const result={...metadata,header_row,preparation};
  const filter={sheet_name:'current',column_index:3,price_flags:['RL'],columns:[]};
  fetcher.mockResolvedValueOnce(answer({...result,sheets:[{...sheet,header_row}]}))
    .mockResolvedValueOnce(answer({...result,sheet_name:'current',column_index:3,header:'RP/RL',values:[]}))
    .mockResolvedValueOnce(answer({...result,preview_sha256:'b'.repeat(64),additive_checked:false,
      sheets:[{sheet_name:'current',data_rows:2,matched_rows:1,unique_count:1,price_flags:['RL'],applied_filters:[],is_baseline:false}]}))
    .mockResolvedValueOnce(answer({...metadata,sheets:[{...sheet,header_row:3}]}));
  const inspected=await inspectAnfWorkbook(scope,source,signal(),preparation,header_row);
  expect(inspected.sheets[0].header_row).toBe(header_row);
  await filterAnfWorkbook(scope,source,filter,signal(),preparation,header_row);
  expect((await previewAnfWorkbook(scope,source,parameters,signal(),preparation,header_row)).header_row).toBe(header_row);
  await inspectAnfWorkbook(scope,source,signal(),preparation);
  expect(fetcher.mock.calls.slice(1).map(([path])=>path.split('?')[0].split('/').at(-1))).toEqual([
    'workbook-inspections','workbook-filter-values','workbook-previews','workbook-inspections']);
  expect(fetcher.mock.calls.slice(1).map(([,options])=>JSON.parse(options.body as string))).toEqual([
    {preparation_id:'original',selection:{},header_row},
    {preparation_id:'original',selection:filter,header_row},
    {preparation_id:'original',selection:{sheets:['current'],baseline_sheet:null,filters:[]},header_row},
    {preparation_id:'original',selection:{}},
  ]);
});

it('阻止无效行号、无原件的手动检查和缺失或不匹配的表头回执',async()=>{
  const {source,metadata,sheet,fetcher}=await originalFixture();
  const {preparation}=await prepareAnfWorkbook(scope,source,signal());
  for (const row of [0,-1,1.5,1048577,NaN,Infinity]) {
    await expect(inspectAnfWorkbook(scope,source,signal(),preparation,row)).rejects.toMatchObject({code:'VALIDATION_ERROR'});
  }
  await expect(inspectAnfWorkbook(scope,source,signal(),undefined,2)).rejects.toMatchObject({code:'VALIDATION_ERROR'});
  expect(fetcher).toHaveBeenCalledTimes(1);
  for (const change of [{},{header_row:3},{header_row:2,sheets:[{...sheet,header_row:3}]}]) {
    fetcher.mockResolvedValueOnce(answer({...metadata,sheets:[sheet],...change}));
    await expect(inspectAnfWorkbook(scope,source,signal(),preparation,2)).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  }
  fetcher.mockResolvedValueOnce(answer({...metadata,sheet_name:'current',column_index:3,header:'RP/RL',values:[]}))
    .mockResolvedValueOnce(answer({...metadata,header_row:1,preview_sha256:'b'.repeat(64),additive_checked:false,
      sheets:[{sheet_name:'current',data_rows:2,matched_rows:1,unique_count:1,price_flags:['RL'],applied_filters:[],is_baseline:false}]}));
  await expect(filterAnfWorkbook(scope,source,{sheet_name:'current',column_index:3,price_flags:['RL'],columns:[]},signal(),preparation,2))
    .rejects.toMatchObject({code:'INVALID_RESPONSE'});
  await expect(previewAnfWorkbook(scope,source,parameters,signal(),preparation,2)).rejects.toMatchObject({code:'INVALID_RESPONSE'});
});

it.each([
  [413,'FILE_SIZE_LIMIT','20 MiB'],
  [413,'ANF_WORKBOOK_TOO_LARGE','展开后的内容过大'],
  [413,'BAPE_TARGET_TOO_LARGE','展开后的内容过大'],
  [413,'WORKBOOK_PREPARATION_TOO_LARGE','移除无关列'],
  [422,'BAPE_INVALID_WORKBOOK','另存为 Excel 工作簿'],
  [422,{code:'INVALID_WORKBOOK',message:'请检查表头'},'请检查表头'],
  [422,'INVALID_WORKBOOK','核对文件格式'],
] as const)('首次明确拒收才允许主动重新读取 %i %j',async (status,detail,reason)=>{
  const {source,fetcher,metadata}=await originalFixture();
  fetcher.mockResolvedValueOnce(answer({detail},status))
    .mockResolvedValueOnce(answer({status:'NOT_FOUND',scope:metadata.scope,preparation:null,inspection:null,task:null}));
  await expect(prepareAnfWorkbook(scope,source,signal())).rejects.toThrow(reason);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await prepareAnfWorkbook(scope,source,signal());
  expect(fetcher.mock.calls.map(([,options])=>options.method)).toEqual(['POST','GET','POST']);
  const keys=fetcher.mock.calls.map(([,options])=>new Headers(options.headers).get('Idempotency-Key'));
  expect(fetcher.mock.calls[1][0]).toContain('idempotency_key='+keys[0]);
  expect(keys[0]).toBe(keys[2]);
});

it('重读前核实原件范围和空回执，同键重传断线后禁止再传',async()=>{
  const {source,fetcher,metadata}=await originalFixture();
  const missing={status:'NOT_FOUND',scope:metadata.scope,preparation:null,inspection:null,task:null};
  fetcher.mockResolvedValueOnce(answer({detail:'WORKBOOK_PREPARATION_TOO_LARGE'},413));
  await expect(prepareAnfWorkbook(scope,source,signal())).rejects.toThrow('原表未接收');
  for (const change of [{scope:{...metadata.scope,brand:'HCO'}},{preparation:{}},{inspection:{}},{task:{}},{task:undefined}]) {
    fetcher.mockResolvedValueOnce(answer({...missing,...change}));
    await expect(prepareAnfWorkbook(scope,source,signal())).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  }
  fetcher.mockResolvedValueOnce(answer(missing)).mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(answer(missing));
  await expect(prepareAnfWorkbook(scope,source,signal())).rejects.toMatchObject({outcome:'UNKNOWN'});
  await expect(prepareAnfWorkbook(scope,source,signal())).rejects.toMatchObject({outcome:'UNKNOWN'});
  expect(fetcher.mock.calls.filter(([,options])=>options.method==='POST')).toHaveLength(2);
});

it.each(['超时','403','归档中','旧键'])('原表 A %s 后改选同名同大小 B，再选 A 用原键查回，不重新上传',async mode=>{
  const {source,fetcher,metadata,sheet,reference}=await originalFixture();
  let key='legacy-key';
  if (mode==='旧键') {
    localStorage.setItem('ops-anf-workbook:'+anfCanonical(scope),JSON.stringify({
      scope,file:await describeAnfFile(source),key,attempted:true}));
  } else {
    if (mode==='超时') fetcher.mockRejectedValueOnce(new Error('lost'));
    if (mode==='403') fetcher.mockResolvedValueOnce(answer({detail:'DENIED'},403));
    if (mode==='归档中') fetcher.mockImplementationOnce(async (_url,options)=>answer({
      ...metadata,sheets:[sheet],preparation:{...reference,original_state:'PENDING',key:new Headers(options.headers).get('Idempotency-Key')}}));
    await expect(prepareAnfWorkbook(scope,source,signal())).rejects.toBeTruthy();
    key=new Headers(fetcher.mock.calls[0][1].headers).get('Idempotency-Key')!;
  }
  const other=file('alternate'), otherMeta=await meta(other);
  fetcher.mockImplementationOnce(async (_url,options)=>answer({...otherMeta,sheets:[sheet],
    preparation:{...reference,task_id:'other',key:new Headers(options.headers).get('Idempotency-Key')}}));
  await prepareAnfWorkbook(scope,other,signal());
  const parked=Object.keys(localStorage).find(name=>name.includes(':pending:'))!;
  expect(parked).not.toContain(source.name);
  expect(localStorage.getItem(parked)).toBe(key);
  const preparation={...reference,key};
  fetcher.mockResolvedValueOnce(answer({status:'FOUND',scope:metadata.scope,preparation,task:null,
    inspection:{...metadata,sheets:[sheet],preparation}}));
  expect((await prepareAnfWorkbook(scope,file(),signal())).preparation).toEqual(preparation);
  expect(fetcher.mock.calls.at(-1)![0]).toContain('idempotency_key='+key);
  expect(fetcher.mock.calls.map(([,options])=>options.method)).toEqual(mode==='旧键'?['POST','GET']:['POST','POST','GET']);
  expect(localStorage.getItem(parked)).toBeNull();
});

it('多份未决原表各自保留原键，清理其中一份不影响其他原件',async()=>{
  const {source,fetcher,metadata}=await originalFixture();
  const second=file('synthetic','other.xlsx'),third=file('third');
  for (const item of [source,second,third]) {
    fetcher.mockRejectedValueOnce(new Error('lost'));
    await expect(prepareAnfWorkbook(scope,item,signal())).rejects.toMatchObject({outcome:'UNKNOWN'});
  }
  const keys=fetcher.mock.calls.map(([,options])=>new Headers(options.headers).get('Idempotency-Key')!);
  expect(new Set(keys).size).toBe(3);
  clearAnfWorkbookPreparation(scope,keys[0]);
  expect(JSON.stringify(localStorage)).not.toContain(keys[0]);
  for (const [index,item] of [[1,second],[2,third],[1,second]] as const) {
    fetcher.mockResolvedValueOnce(answer({status:'NOT_FOUND',scope:metadata.scope,task:null,preparation:null,inspection:null}));
    await expect(prepareAnfWorkbook(scope,item,signal())).rejects.toMatchObject({outcome:'UNKNOWN'});
    expect(fetcher.mock.calls.at(-1)![0]).toContain('idempotency_key='+keys[index]);
  }
  expect(fetcher.mock.calls.map(([,options])=>options.method)).toEqual(['POST','POST','POST','GET','GET','GET']);
});

it.each([[413,'ARCHIVE_REQUEST_REJECTED'],[403,'PERMISSION_DENIED'],[502,'FILE_SIZE_LIMIT'],[422,'OTHER'] ] as const)(
  '未知、权限不足或非首次拒收不重发，查不到也保留原键 %i %s',async (status,detail)=>{
    const {source,fetcher}=await originalFixture();
    fetcher.mockResolvedValueOnce(answer({detail},status))
      .mockResolvedValueOnce(answer({status:'NOT_FOUND'})).mockResolvedValueOnce(answer({status:'NOT_FOUND'}));
    await expect(prepareAnfWorkbook(scope,source,signal())).rejects.toBeTruthy();
    await expect(prepareAnfWorkbook(scope,source,signal())).rejects.toThrow('不要反复点击');
    await expect(prepareAnfWorkbook(scope,source,signal())).rejects.toMatchObject({outcome:'UNKNOWN'});
    expect(fetcher.mock.calls.map(([,options])=>options.method)).toEqual(['POST','GET','GET']);
    expect(fetcher.mock.calls[2][0]).toBe(fetcher.mock.calls[1][0]);
});

it.each([[413,'FILE_SIZE_LIMIT'],[413,'WORKBOOK_PREPARATION_TOO_LARGE'],[422,'BAPE_INVALID_WORKBOOK']] as const)(
  '补传原件收到 %i %s 仍先查回原草稿，不把已存在的任务当作未创建',async(status,detail)=>{
  const {source,metadata,sheet,fetcher,reference}=await originalFixture();
  fetcher.mockRejectedValueOnce(new Error('lost response'));
  await expect(prepareAnfWorkbook(scope,source,signal())).rejects.toMatchObject({outcome:'UNKNOWN'});
  const key=new Headers(fetcher.mock.calls[0][1].headers).get('Idempotency-Key');
  const preparation={...reference,key,original_state:'NOT_STAGED'};
  fetcher.mockResolvedValueOnce(answer({status:'FOUND',scope:metadata.scope,preparation,task:null,
    inspection:{...metadata,preparation,sheets:[sheet]}}))
    .mockResolvedValueOnce(answer({detail},status))
    .mockResolvedValueOnce(answer({status:'NOT_FOUND',scope:metadata.scope,task:null,preparation:null,inspection:null}));
  const resumed=prepareAnfWorkbook(scope,source,signal());
  if (detail==='FILE_SIZE_LIMIT') await expect(resumed).rejects.toThrow('已保留原准备记录');
  else await expect(resumed).rejects.toMatchObject({status,code:detail,outcome:'UNKNOWN'});
  await expect(prepareAnfWorkbook(scope,source,signal())).rejects.toMatchObject({outcome:'UNKNOWN'});
  expect(fetcher.mock.calls.map(([,options])=>options.method)).toEqual(['POST','GET','POST','GET']);
  expect(fetcher.mock.calls[3][0]).toBe(fetcher.mock.calls[1][0]);
});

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
it('接受新版两列表和旧版有标记表，拒绝标记与列号或可选值不符的回执',async()=>{
  const f=file(),m=await meta(f);
  const lean={name:'current',valid:true,fields:{brand:0,code:1},headers:[{index:0,label:'Brand',letter:'A'},{index:1,label:'KIC',letter:'B'}],
    has_price_flag:false,estimated_rows:3,error:null,price_flag_options:[]};
  const flagged={...lean,fields:{...lean.fields,flag:2},has_price_flag:true,price_flag_options:[{value:'RL',count:2}]};
  const fetcher=vi.fn();
  vi.stubGlobal('fetch',fetcher);
  for (const sheet of [lean,flagged,{...flagged,has_price_flag:undefined}]) {
    fetcher.mockResolvedValueOnce(answer({...m,sheets:[sheet]}));
    expect((await inspectAnfWorkbook(scope,f,signal())).sheets[0]).toEqual(sheet);
  }
  for (const delta of [{has_price_flag:1},{has_price_flag:true},{has_price_flag:undefined},{fields:{brand:0}},
    {fields:flagged.fields},{price_flag_options:flagged.price_flag_options}]) {
    fetcher.mockResolvedValueOnce(answer({...m,sheets:[{...lean,...delta}]}));
    await expect(inspectAnfWorkbook(scope,f,signal())).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  }
});

it('只允许 Price Flag 显式空数组代表不限，不能放宽其他必选值或把不限改为 RL',async()=>{
  const f=file(),m=await meta(f);
  const filter={sheet_name:'current',price_flags:[],columns:[]};
  const selection={...parameters,filters:[filter]};
  expect(normalizeAnfParameters(selection)).toEqual(selection);
  expect(isAnfReviewPreset({kind:'af-hco-review',schema_version:1,parameters:selection,column_headers:[]})).toBe(true);
  for (const delta of [{price_flags:undefined},{price_flags:null},{price_flags:['RL','RL']},{columns:[{column_index:36,values:[]}]}]) {
    expect(()=>normalizeAnfParameters({...parameters,filters:[{...filter,...delta}]} as never)).toThrow();
  }
  const data={...m,additive_checked:false,sheets:[{sheet_name:'current',is_baseline:false,
    data_rows:10,brand_rows:7,matched_rows:7,unique_count:5,price_flags:[],applied_filters:[],
    periods:[{value:'12/1–12/8',count:4},{value:'',count:2}]}]};
  const fetcher=vi.fn().mockResolvedValueOnce(answer({...m,sheet_name:'current',column_index:36,header:'生效时间',values:[]}))
    .mockResolvedValueOnce(answer(data));
  vi.stubGlobal('fetch',fetcher);
  await filterAnfWorkbook(scope,f,{...filter,column_index:36},signal());
  expect(JSON.parse(fetcher.mock.calls[0][1].body.get('selection')).price_flags).toEqual([]);
  expect(await previewAnfWorkbook(scope,f,selection,signal())).toEqual(data);
  expect(JSON.parse(fetcher.mock.calls[1][1].body.get('selection')).filters).toEqual([filter]);
  for (const delta of [{price_flags:['RL']},...[0,6,11,7.5,'7',null].map(brand_rows=>({brand_rows})),
    ...[null,{},[null],[{value:'A',count:6}],[{value:1,count:5}],[{value:'A',count:0}],
      [{value:'A',count:3},{value:'A',count:2}],[{value:'A',count:4},{value:'B',count:4}],
      [{value:'A',count:1}]].map(periods=>({periods}))]) {
    fetcher.mockResolvedValueOnce(answer({...data,sheets:[{...data.sheets[0],...delta}]}));
    await expect(previewAnfWorkbook(scope,f,selection,signal())).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  }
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

import {beforeEach, describe, expect, it, vi} from 'vitest';
import {existsSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {reviewCollectionFixture} from '../test/reviewCollectionFixture';
import {ApiError, coreRequest} from './core';
import {readReviewCollection, readReviewCollections, reviewApplication, type ReviewCollectionScope} from './reviewCollections';

vi.mock('./core', async original => ({...await original<typeof import('./core')>(), coreRequest: vi.fn()}));
const request = vi.mocked(coreRequest);
const scope: ReviewCollectionScope = {actorId: 'employee-fixture', brandId: 'e4df136a99874a164cf5910e8f8921c9', view: 'employee'};
const row = () => ({task_id: 'review-fixture', employee_id: scope.actorId, brand_id: scope.brandId,
  application_id: reviewApplication, module_id: 'P4', revision: 2, state: 'COMPLETED', review_outcome: 'FAIL',
  collection: {source_state: 'NOT_CONNECTED', state: 'UNKNOWN'}});
const page = (items: unknown[] = [row()]) => ({source: 'core_service_task_workspaces', items, next_cursor: null});
beforeEach(() => { request.mockReset(); });
const factsFixture = reviewCollectionFixture('af_hco_collection_v1.json');

describe('review collection read boundary', () => {
  it.each(['QUEUED','WAITING_FOR_USER','INCOMPLETE','FAILED'])('保留正式浏览器复查的执行设备和状态 %s',async state=>{
    request.mockResolvedValue({...row(),state,execution_id:'exec',execution_device:'browser',review_outcome:'UNKNOWN'});
    const task=await readReviewCollection(scope,'review-fixture');
    expect(task).toMatchObject({state,execution_device:'browser',execution_id:'exec'});
    expect(task.start_status).toBeUndefined();
  });
  it.each([{execution_id:undefined},{execution_device:'other'},{start_status:'MANUAL'}])('拒绝设备与授权冲突 %j',async patch=>{
    request.mockResolvedValue({...row(),state:'QUEUED',execution_id:'exec',execution_device:'browser',...patch});
    await expect(readReviewCollection(scope,'review-fixture')).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  });
  it('仅管理详情采用脱敏姓名与最小追溯，不在员工响应默许管理信息',async()=>{
    const trace={coverage:'CONFIRMED_ONLINE_LINKS_ONLY',operation_receipts:{source_state:'NOT_CONNECTED',items:[],truncated:false},audit_events:{source_state:'NOT_CONNECTED',items:[],truncated:false}};
    request.mockResolvedValue({...row(),employee_name:'合成员工',trace});
    const admin={...scope,actorId:'admin-fixture',view:'admin' as const};
    await expect(readReviewCollection(admin,'review-fixture')).resolves.toMatchObject({employee_name:'合成员工',trace});
    await expect(readReviewCollection(scope,'review-fixture')).rejects.toMatchObject({code:'INVALID_RESPONSE'});
    request.mockResolvedValue({...row(),employee_name:'bad\nname'});
    await expect(readReviewCollection(admin,'review-fixture')).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  });
  it('旧失败字段缺失保持缺失，显式未知保持null，确认零保持零',async()=>{
    for(const failed of ['omitted',null,0] as const){
      const activities={...factsFixture.activities,...(failed==='omitted'?{}:{details_failed:failed})};
      request.mockResolvedValue({...row(),collection:{...factsFixture,source_state:'AVAILABLE',activities}});
      const value=(await readReviewCollection(scope,'review-fixture')).collection;
      if(value.source_state!=='AVAILABLE')throw Error('fixture');
      if(failed==='omitted')expect(value.activities).not.toHaveProperty('details_failed');
      else expect(value.activities.details_failed).toBe(failed);
    }
  });
  it('详情失败只采用显式来源，缺失不以候选减已读推算',async()=>{
    const collection={...factsFixture,source_state:'AVAILABLE',activities:{...factsFixture.activities,complete:false,details_read:1,details_total:3,details_failed:1}};
    request.mockResolvedValue(page([{...row(),collection}]));
    expect((await readReviewCollections(scope)).items[0].collection).toMatchObject({activities:{details_failed:1,details_read:1,details_total:3}});
  });
  it.each([-1,4,'1',true])('非法详情失败计数不能成为已核实事实：%j',failed=>{
    request.mockResolvedValue(page([{...row(),collection:{...factsFixture,source_state:'AVAILABLE',activities:{...factsFixture.activities,details_read:1,details_total:3,details_failed:failed}}}]));
    return expect(readReviewCollections(scope)).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  });
  it('原采集接口保留可信排期及时间，员工与管理筛选共用状态',async()=>{
    const scheduled={...row(),state:'SCHEDULED',execution_id:'execution-1',schedule_id:'schedule-1',scheduled_for:'2035-01-02T02:00:00Z',schedule_status:'SCHEDULED'};
    request.mockResolvedValue(page([scheduled]));
    expect((await readReviewCollections(scope,{state:'SCHEDULED'})).items[0]).toMatchObject({state:'SCHEDULED',schedule_id:'schedule-1',scheduled_for:scheduled.scheduled_for});
    expect(request.mock.calls[0][0]).toContain('state=SCHEDULED');
  });
  it.each([{execution_id:undefined},{schedule_id:undefined},{scheduled_for:'2035-02-30T10:00:00Z'},{schedule_status:'RUNNING'}])('不把损坏的排期信息当成已确认计划：%j',async delta=>{
    request.mockResolvedValue(page([{...row(),state:'SCHEDULED',execution_id:'execution-1',schedule_id:'schedule-1',scheduled_for:'2035-01-02T02:00:00Z',schedule_status:'SCHEDULED',...delta}]));
    await expect(readReviewCollections(scope)).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  });
  it('reads the actual P4 producer fixture without replacing unknowns or leaking private fields', async () => {
    request.mockResolvedValue(page([{...row(), collection:{...factsFixture,source_state:'AVAILABLE',browser_url:'private',
      products:{...factsFixture.products,token:'private'}}}]));
    const value = (await readReviewCollections(scope, {from:'2026-12-07',to:'2026-12-07',state:'COMPLETED'})).items[0].collection;
    expect(value).toEqual({...factsFixture,source_state:'AVAILABLE'});
    expect(request.mock.calls[0][0]).toContain('from=2026-12-07&to=2026-12-07&state=COMPLETED');
  });
  it.each([{products:{...factsFixture.products,records:true}}, {products:{...factsFixture.products,total:-1}},
    {activities:{...factsFixture.activities,details_total:undefined}}, {updated_at:'2026-12-07T12:00:00'}, {updated_at:'2026-02-30T12:00:00Z'},
    {error_code:'private error detail'}])('rejects malformed collection facts %j', async change => {
    request.mockResolvedValue(page([{...row(),collection:{...factsFixture,source_state:'AVAILABLE',...change}}]));
    await expect(readReviewCollections(scope)).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  });
  it('does not manufacture zero when producer facts are unavailable', async () => {
    request.mockResolvedValue(page([{...row(),collection:{source_state:'UNAVAILABLE',state:'UNKNOWN',products:{records:0}}}]));
    expect((await readReviewCollections(scope)).items[0].collection).toEqual({source_state:'UNAVAILABLE',state:'UNKNOWN'});
  });
  it('rejects successful responses that do not satisfy the requested time or state filter',async ()=>{
    request.mockResolvedValue(page([{...row(),collection:{...factsFixture,source_state:'AVAILABLE'}}]));
    await expect(readReviewCollections(scope,{from:'2026-12-08',to:'2026-12-08'})).rejects.toMatchObject({code:'INVALID_RESPONSE'});
    await expect(readReviewCollections(scope,{state:'RUNNING'})).rejects.toMatchObject({code:'INVALID_RESPONSE'});
    request.mockResolvedValue(page());
    await expect(readReviewCollections(scope,{from:'2026-12-07',to:'2026-12-07'})).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  });
  it.each([{from:'2026-12-07'}, {from:'2026-02-30',to:'2026-12-07'}, {from:'2026-12-08',to:'2026-12-07'}, {state:'SUCCESS'}])('refuses invalid filters before requesting %j', async filter => {
    await expect(readReviewCollections(scope, filter)).rejects.toMatchObject({code:'VALIDATION_ERROR'});
    expect(request).not.toHaveBeenCalled();
  });
  it('keeps execution completion, business failure and unconnected collection distinct', async () => {
    request.mockResolvedValue(page());
    const signal = new AbortController().signal;
    const result = await readReviewCollections(scope, {}, signal);
    expect(result.items[0]).toMatchObject({state: 'COMPLETED', review_outcome: 'UNKNOWN', collection: {source_state: 'NOT_CONNECTED', state: 'UNKNOWN'},
      review_result: {source_state:'NOT_CONNECTED',outcome:'UNKNOWN'}});
    expect(result.items[0].collection).not.toHaveProperty('count');
    const [path, options] = request.mock.calls[0];
    expect(path).toContain('/me/review-collections?');
    expect(new URLSearchParams(path.split('?')[1]).get('application_id')).toBe(reviewApplication);
    expect(options?.signal).toBe(signal);
  });

  it.each([
    {employee_id: 'other-employee'}, {brand_id: 'ac21743329a6a4f80f7be4438c19c5ef'},
    {application_id: 'p1-daily'}, {module_id: 'P1'}, {revision: 0}, {revision: 1.5},
    {collection: {source_state: 'AVAILABLE', state: 'COMPLETED'}}, {review_outcome: 'SUCCESS'},
  ])('rejects mismatched or unproven response despite HTTP success: %j', async change => {
    request.mockResolvedValue(page([{...row(), ...change}]));
    await expect(readReviewCollections(scope)).rejects.toMatchObject({code: 'INVALID_RESPONSE'});
  });

  it('never forwards workspace payload or private archive metadata', async () => {
    request.mockResolvedValue(page([{...row(), payload: {secret: 'synthetic'}, file_archive: {state: 'VERIFIED',
      output: {state: 'VERIFIED', local_ref: 'private-path', files: [{file_id: 'report-fixture', path: 'private-path'}]}}}]));
    const result = await readReviewCollections(scope);
    expect(result.items[0]).not.toHaveProperty('payload');
    expect(result.items[0].file_archive).toEqual({state: 'VERIFIED', output: {state: 'VERIFIED', files: [{file_id: 'report-fixture'}]}});
  });

  it('uses admin scope and verifies the requested employee filter', async () => {
    const admin = {...scope, actorId: 'admin-fixture', view: 'admin' as const, employeeId: scope.actorId};
    request.mockResolvedValue(page());
    await readReviewCollections(admin, {limit: 10, cursor: 'opaque-fixture'});
    expect(request.mock.calls[0][0]).toContain('/admin/review-collections?');
    expect(new URLSearchParams(request.mock.calls[0][0].split('?')[1]).get('employee_id')).toBe(scope.actorId);
    request.mockResolvedValue(page([{...row(), employee_id: 'other-employee'}]));
    await expect(readReviewCollections(admin)).rejects.toMatchObject({code: 'INVALID_RESPONSE'});
  });

  it('refuses employee impersonation and invalid pagination before requesting', async () => {
    await expect(readReviewCollections({...scope, employeeId: 'other-employee'})).rejects.toMatchObject({code: 'VALIDATION_ERROR'});
    await expect(readReviewCollections(scope, {limit: 101})).rejects.toMatchObject({code: 'VALIDATION_ERROR'});
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects duplicated tasks and malformed page cursors', async () => {
    request.mockResolvedValue(page([row(), row()]));
    await expect(readReviewCollections(scope)).rejects.toMatchObject({code: 'INVALID_RESPONSE'});
    request.mockResolvedValue({...page(), next_cursor: ''});
    await expect(readReviewCollections(scope)).rejects.toMatchObject({code: 'INVALID_RESPONSE'});
  });

  it.each(['SIT_SYNTHETIC_ACCEPTANCE', undefined, 'FUTURE_SOURCE', null])('只识别记录顶层明确的合成标记 %s', async mode => {
    const value = {...row(), ...(mode === undefined ? {} : {collection_source_mode: mode}),
      collection: {...factsFixture, source_state: 'AVAILABLE', collection_source_mode: 'SIT_SYNTHETIC_ACCEPTANCE'}};
    request.mockResolvedValueOnce(value).mockResolvedValueOnce(page([value]));
    const employee = await readReviewCollection(scope, value.task_id);
    const admin = (await readReviewCollections({...scope, view:'admin'})).items[0];
    for (const task of [employee, admin]) {
      if (mode === 'SIT_SYNTHETIC_ACCEPTANCE') expect(task.collection_source_mode).toBe(mode);
      else expect(task).not.toHaveProperty('collection_source_mode');
      expect(task.collection).toEqual({...factsFixture, source_state:'AVAILABLE'});
    }
  });

  it('任务创建日、业务完成日分别核对上海日期，不沿用采集更新时间',async()=>{
    const admin={...scope,view:'admin' as const};
    const record={...row(),task_created_at:'2026-12-01T16:05:00Z',
      collection:{...factsFixture,source_state:'AVAILABLE',finished_at:'2026-12-07T12:00:00+08:00'}};
    const reply=(basis:string)=>({...page([record]),source:'CORE_REVIEW_TASK_PROJECTION',date_basis:basis});
    for (const [basis,day] of [['task_created','2026-12-02'],['business_completed','2026-12-07']] as const) {
      request.mockResolvedValue(reply(basis));
      const result=await readReviewCollections(admin,{date_basis:basis,from:day,to:day});
      expect(result.items[0].task_created_at).toBe(record.task_created_at);
      expect(request.mock.calls.at(-1)?.[0]).toContain('date_basis='+basis);
      await expect(readReviewCollections(admin,{date_basis:basis,from:'2026-12-04',to:'2026-12-04'})).rejects.toMatchObject({code:'INVALID_RESPONSE'});
    }
    request.mockResolvedValue({...record,state:'UNKNOWN'});
    expect((await readReviewCollection(admin,record.task_id,undefined,'task_created')).state).toBe('UNKNOWN');
    expect(request.mock.calls.at(-1)?.[0]).toContain('date_basis=task_created');
    request.mockResolvedValue(page([record]));
    await expect(readReviewCollections(admin,{date_basis:'task_created',from:'2026-12-02',to:'2026-12-02'})).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  });

  it('reads the exact detail object instead of another task', async () => {
    request.mockResolvedValue(row());
    await expect(readReviewCollection(scope, 'review-fixture')).resolves.toMatchObject({task_id: 'review-fixture'});
    await expect(readReviewCollection(scope, 'other-task')).rejects.toMatchObject({code: 'INVALID_RESPONSE'});
  });

  it.each([[503, 'REVIEW_COLLECTION_UNAVAILABLE'], [403, 'PERMISSION_DENIED']] as const)(
    'propagates server error %s without fabricating empty data', async (status, code) => {
    const expected = new ApiError(status, code);
    request.mockRejectedValue(expected);
    await expect(readReviewCollections(scope)).rejects.toMatchObject({status, code});
  });
});

function resultFixture(name='af_hco_review_result_v1.json'): Record<string, any> {
  const local=readFileSync(resolve('src/test/fixtures',name));
  const producer=resolve('../../functions/p4/tests/fixtures',name);
  if (existsSync(producer) && !local.equals(readFileSync(producer))) throw new Error('P4 result fixture drift');
  return JSON.parse(local.toString('utf8'));
}

describe('bounded P4 business result',()=>{
  it('accepts actual nonempty producer PASS and refuses an empty comparison masquerading as PASS',async()=>{
    const facts=resultFixture('af_hco_review_result_pass_v1.json');
    request.mockResolvedValue({...row(),review_outcome:'PASS',review_result:{...facts,source_state:'AVAILABLE'}});
    expect((await readReviewCollection(scope,'review-fixture')).review_result).toMatchObject({outcome:'PASS',complete:true});
    const sheet=facts.products.sheets[0];
    for(const key of ['file_product_rows','file_unique_count','backend_record_count','backend_unique_count','matched_count','file_duplicate_count','backend_duplicate_count'])sheet[key]=0;
    sheet.file_duplicates=sheet.backend_duplicates={total:0,items:[],truncated:false};sheet.stage=null;
    request.mockResolvedValue({...row(),review_outcome:'PASS',review_result:{...facts,source_state:'AVAILABLE'}});
    await expect(readReviewCollection(scope,'review-fixture')).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  });
  it('reads the exact real P4 producer fixture independently of execution and archive state',async()=>{
    const facts=resultFixture();
    request.mockResolvedValue({...row(),state:'ARCHIVE_PENDING',review_result:{...facts,source_state:'AVAILABLE'}});
    const result=await readReviewCollection(scope,'review-fixture');
    expect(result.review_outcome).toBe('FAIL');
    expect(result.state).toBe('ARCHIVE_PENDING');
    expect(result.review_result).toEqual({...facts,source_state:'AVAILABLE'});
    if (result.review_result.source_state!=='AVAILABLE') throw new Error('missing facts');
    expect(result.review_result.products.sheets[0].stage?.added_count).toBe(1);
    expect(result.review_result.products.sheets[0].file_duplicates.items).toEqual([{code:'ADD',count:2}]);
  });
  it('retains unknown totals and observed conflicts when source details are incomplete',async()=>{
    const facts=resultFixture();facts.complete=false;facts.outcome='UNKNOWN';
    Object.assign(facts.labels,{status:'UNKNOWN',complete:false,conflicts_total:null});
    request.mockResolvedValue({...row(),review_outcome:'UNKNOWN',review_result:{...facts,source_state:'AVAILABLE'}});
    const result=(await readReviewCollection(scope,'review-fixture')).review_result;
    expect(result).toMatchObject({complete:false,outcome:'UNKNOWN',labels:{conflicts_total:null,observed_conflicts:1}});
  });
  it('keeps total findings and omitted details distinct without replacing identifiers',async()=>{
    const facts=resultFixture();Object.assign(facts.labels,{conflicts_total:12,observed_conflicts:12,truncated:true});
    request.mockResolvedValue({...row(),review_result:{...facts,source_state:'AVAILABLE'}});
    const result=(await readReviewCollection(scope,'review-fixture')).review_result;
    expect(result).toMatchObject({labels:{conflicts_total:12,observed_conflicts:12,truncated:true}});
    if(result.source_state!=='AVAILABLE')throw new Error('missing');
    expect(result.labels.conflicts[0].activity_ids).toEqual(['P123','P124']);
  });
  it('strips unapproved data at every exposed result level',async()=>{
    const facts=resultFixture();facts.secret='private';facts.products.secret='private';
    facts.products.sheets[0].secret='private';facts.labels.conflicts[0].activities[0].secret='private';
    request.mockResolvedValue({...row(),review_result:{...facts,source_state:'AVAILABLE'}});
    const result=(await readReviewCollection(scope,'review-fixture')).review_result;
    expect(JSON.stringify(result)).not.toContain('private');
  });
  it.each([
    (f:Record<string,any>)=>f.schema_version=true,
    (f:Record<string,any>)=>f.outcome='PASS',
    (f:Record<string,any>)=>f.products.complete=false,
    (f:Record<string,any>)=>f.products.sheets[0].matched_count=100,
    (f:Record<string,any>)=>f.products.sheets[0].file_duplicates.items[0].count=1,
    (f:Record<string,any>)=>f.labels.conflicts_total=0,
    (f:Record<string,any>)=>f.labels.conflicts[0].activity_ids=['P123','P125'],
    (f:Record<string,any>)=>f.labels.conflicts[0].overlap_start='2026-12-07T01:00:00',
    (f:Record<string,any>)=>f.labels.conflicts[0].label='x'.repeat(257),
  ])('rejects contradictory or unbounded facts despite HTTP success',async change=>{
    const facts=resultFixture();change(facts);
    request.mockResolvedValue({...row(),review_result:{...facts,source_state:'AVAILABLE'}});
    await expect(readReviewCollection(scope,'review-fixture')).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  });
  it('rejects a success conclusion without verifiable result evidence',async()=>{
    request.mockResolvedValue({...row(),review_outcome:'PASS',review_result:{source_state:'UNAVAILABLE',outcome:'UNKNOWN'}});
    await expect(readReviewCollection(scope,'review-fixture')).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  });
});

describe('管理端任务创建日与异常筛选',()=>{
  const admin={...scope,actorId:'admin-fixture',view:'admin' as const};
  const filter={date_basis:'task_created' as const,from:'2026-12-02',to:'2026-12-02',exception:'technical_failure' as const};
  const record={...row(),state:'FAILED',task_created_at:'2026-12-01T16:00:00Z'};
  const data={...page([record]),source:'CORE_REVIEW_TASK_PROJECTION',date_basis:'task_created',source_state:'PARTIAL'};
  it('保留部分覆盖和创建日期，不按缺失的采集日期过滤',async()=>{
    request.mockResolvedValue(data);
    expect(await readReviewCollections(admin,filter)).toMatchObject({source_state:'PARTIAL',items:[{task_created_at:record.task_created_at}]});
    expect(request.mock.calls.at(-1)?.[0]).toContain('exception=technical_failure');
  });
  it.each(['NOT_CONNECTED','UNAVAILABLE','NO_DATA','INVALID'])('来源 %s 不得夹带任务明细',async source_state=>{
    request.mockResolvedValue({...data,source_state});
    await expect(readReviewCollections(admin,filter)).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  });
  it('员工端不新增异常查询，管理端不接受未知筛选值',async()=>{
    request.mockClear();
    await expect(readReviewCollections(scope,filter)).rejects.toMatchObject({status:422});
    await expect(readReviewCollections(admin,{...filter,exception:'bad' as never})).rejects.toMatchObject({status:422});
    expect(request).not.toHaveBeenCalled();
  });
  it('任务详情返回错误时间口径时不展示',async()=>{
    request.mockResolvedValue({...record,source:data.source,date_basis:'business_completed',source_state:'AVAILABLE'});
    await expect(readReviewCollection(admin,record.task_id,undefined,'task_created')).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  });
});

it('仅管理员读取本页脱敏占用信息，原设备长编号和异常耗时不能展示',async()=>{
  const recovery={device_suffix:'a12345',store_held:false,recovery_mode:'AUTO',recovery_seconds:0};
  const admin={...scope,view:'admin' as const};
  request.mockResolvedValue(page([{...row(),recovery}]));
  expect((await readReviewCollections(admin)).items[0].recovery).toEqual(recovery);
  await expect(readReviewCollections(scope)).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  for(const invalid of [{device_suffix:'full-device-id'},{recovery_seconds:-1},{store_held:'false'}]){
    request.mockResolvedValue(page([{...row(),recovery:{...recovery,...invalid}}]));
    await expect(readReviewCollections(admin)).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  }
});

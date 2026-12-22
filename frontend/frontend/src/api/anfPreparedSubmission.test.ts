import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {webcrypto} from 'node:crypto';
import {describeAnfFile,prepareAnfWorkbook,filterAnfWorkbook,previewAnfWorkbook,type AnfScope,type AnfPreview} from './anfReview';
import {archiveCompletedAnfSubmission,startAnfSubmission,resumeAnfSubmission,getPendingAnfSubmission} from './anfReviewSubmission';

const scope:AnfScope={employee_id:'owner',brand_id:'e4df136a99874a164cf5910e8f8921c9',application_id:'p4-anf-hco-review',shop_id:'ANF0S01'};
const parameters={activity_id:'P123',sheets:['current'],filters:[],product_source:'DATA_QUERY' as const};
const signal=()=>new AbortController().signal;
const answer=(value:unknown)=>new Response(JSON.stringify(value),{status:200});
beforeEach(()=>{
  localStorage.clear();vi.stubGlobal('crypto',webcrypto);
  vi.stubGlobal('navigator',{locks:{request:async (_name:unknown,_options:unknown,callback:(lock:object)=>unknown)=>callback({})}});
  vi.spyOn(document,'cookie','get').mockReturnValue('__Host-ops-core-csrf=synthetic');
});
afterEach(()=>{localStorage.clear();vi.unstubAllGlobals();vi.restoreAllMocks();});
async function fixture(){
  const f=new File(['synthetic'],'plan.xlsx'),read=vi.fn(async()=>new TextEncoder().encode('synthetic').buffer);
  Object.defineProperty(f,'arrayBuffer',{value:read});
  const source=await describeAnfFile(f),calls:{path:string;method:string;body:BodyInit|null|undefined}[]=[];
  let preparation={task_id:'prepared-task',key:'',employee_id:scope.employee_id,original_state:'VERIFIED'},frozen=false;
  const controls={loseUpload:false,loseFreeze:false,wrongOwner:false,rejectFreeze:false};
  const metadata={scope:{brand_id:scope.brand_id,application_id:scope.application_id,shop_id:scope.shop_id,brand:'ANF'},standard_sha256:source.sha256,file_name:f.name,file_size:f.size};
  const inspection=()=>({...metadata,preparation:{...preparation,employee_id:controls.wrongOwner?'other':scope.employee_id},sheets:[{name:'current',valid:true,fields:{brand:0,flag:1,code:2},headers:[{index:0,label:'Brand',letter:'A'}],estimated_rows:2,error:null,price_flag_options:[{value:'RL',count:2}]}]});
  const preview=()=>({...metadata,preparation,preview_sha256:'b'.repeat(64),additive_checked:false,sheets:[{sheet_name:'current',data_rows:2,matched_rows:2,unique_count:1,price_flags:['RL'],applied_filters:[],is_baseline:false}]});
  const task=()=>({...scope,task_id:preparation.task_id,tool:'anf',operation:'activity_review',brand:'ANF',pilot:1,execution_contract:'af-hco-review-v1',standard_sha256:source.sha256,parameters,state:'PREPARED',revision:2,
    file_archive:{state:'PENDING',inputs:{state:'VERIFIED',files:[{object_id:'original',role:'frozen_plan_source',name:f.name,mime:'application/octet-stream',size:f.size,sha256:source.sha256,operation_id:'original-op',file_id:'original-file'}]},output:{state:'NOT_STAGED',files:[]}}});
  vi.stubGlobal('fetch',vi.fn(async(url:string,options:RequestInit)=>{
    const parsed=new URL(url,'https://portal.test'),path=parsed.pathname,method=options.method??'GET';calls.push({path,method,body:options.body});
    if(path.endsWith('/workbook-preparations')){
      if(method==='GET')return answer({status:'FOUND',preparation,inspection:inspection(),task:frozen?task():null});
      preparation={...preparation,key:new Headers(options.headers).get('Idempotency-Key')!};
      if(controls.loseUpload)throw Error('lost upload response');
      return answer(inspection());
    }
    if(path.endsWith('/workbook-filter-values'))return answer({...metadata,preparation,sheet_name:'current',column_index:3,header:'Group',values:[{key:'s:A',label:'A',count:2}]});
    if(path.endsWith('/workbook-previews'))return answer(preview());
    if(path.endsWith('/freeze')){if(controls.rejectFreeze)return new Response(JSON.stringify({detail:'PERMISSION_DENIED'}),{status:403});frozen=true;if(controls.loseFreeze)throw Error('lost freeze response');return answer(task());}
    if(path.endsWith('/dispatch'))return answer({...task(),state:'QUEUED',revision:3,execution_id:'execution-1'});
    throw Error('unexpected request '+path);
  }));
  return {f,read,calls,controls,preview,inspection};
}
it.each([true,false])('原表写入前等待本次核权，核权恢复为 %s',async allowed=>{
  const test=await fixture(),controller=new AbortController();
  let release!:()=>void;
  const hold=vi.fn(()=>new Promise<void>(resolve=>{release=resolve;}));
  const result=prepareAnfWorkbook(scope,test.f,controller.signal,undefined,undefined,hold);
  await vi.waitFor(()=>expect(hold).toHaveBeenCalledOnce());
  expect(test.calls).toEqual([]);
  if(!allowed)controller.abort();
  release();
  if(allowed)await expect(result).resolves.toHaveProperty('preparation.task_id','prepared-task');
  else await expect(result).rejects.toHaveProperty('name','AbortError');
  expect(test.calls.filter(call=>call.method==='POST')).toHaveLength(allowed?1:0);
});
it('一次上传后筛选和预览仅传引用，确认冻结同任务而不再创建或上传',async()=>{
  const test=await fixture(),inspection=await prepareAnfWorkbook(scope,test.f,signal());
  await filterAnfWorkbook(scope,test.f,{sheet_name:'current',price_flags:['RL'],columns:[],column_index:3},signal(),inspection.preparation);
  const preview=await previewAnfWorkbook(scope,test.f,parameters,signal(),inspection.preparation);
  const journal=await startAnfSubmission(scope,test.f,parameters,undefined,preview);
  expect(journal.phase).toBe('FREEZE_PENDING');expect(journal.key).toBe(inspection.preparation!.key);
  expect((await resumeAnfSubmission(scope,test.f,signal(),journal.key)).execution_id).toBe('execution-1');
  expect(test.calls.filter(call=>call.body instanceof FormData)).toHaveLength(1);
  expect(test.calls.map(call=>call.path.split('/').at(-1))).toEqual(['workbook-preparations','workbook-filter-values','workbook-previews','freeze','dispatch']);
  expect(JSON.parse(test.calls[1].body as string)).toMatchObject({preparation_id:'prepared-task'});
  expect(test.read).toHaveBeenCalledTimes(1);
});
it('原件响应丢失后只查原准备键，不再次发送文件',async()=>{
  const test=await fixture();test.controls.loseUpload=true;
  const stages:string[]=[];
  const read=()=>prepareAnfWorkbook(scope,test.f,signal(),undefined,stage=>stages.push(stage));
  await expect(read()).rejects.toBeTruthy();
  expect((await read()).preparation!.task_id).toBe('prepared-task');
  expect(stages).toEqual(['local','send','local','lookup']);
  expect(test.calls.map(call=>call.method)).toEqual(['POST','GET']);
});
it('冻结响应丢失后只读回同稿已冻结任务，再继续原派发',async()=>{
  const test=await fixture(),inspection=await prepareAnfWorkbook(scope,test.f,signal());
  const preview=await previewAnfWorkbook(scope,test.f,parameters,signal(),inspection.preparation);
  const journal=await startAnfSubmission(scope,test.f,parameters,undefined,preview);test.controls.loseFreeze=true;
  await expect(resumeAnfSubmission(scope,test.f,signal(),journal.key)).rejects.toBeTruthy();
  expect(getPendingAnfSubmission(scope)?.phase).toBe('FREEZE_PENDING');
  expect((await resumeAnfSubmission(scope,test.f,signal(),journal.key)).execution_id).toBe('execution-1');
  expect(test.calls.filter(call=>call.path.endsWith('/freeze'))).toHaveLength(1);
  expect(test.calls.slice(-2).map(call=>call.method)).toEqual(['GET','POST']);
});
it('准备回执绑定另一员工时拒绝，不读取筛选或派发',async()=>{
  const test=await fixture();test.controls.wrongOwner=true;
  await expect(prepareAnfWorkbook(scope,test.f,signal())).rejects.toBeTruthy();
  expect(test.calls).toHaveLength(1);
});

it('另一页签已消费同稿后，迟到预览不能重新提交或沿用旧执行',async()=>{
  const test=await fixture(),inspection=await prepareAnfWorkbook(scope,test.f,signal());
  const stalePreview=await previewAnfWorkbook(scope,test.f,parameters,signal(),inspection.preparation);
  const journal=await startAnfSubmission(scope,test.f,parameters,undefined,stalePreview);
  const task=await resumeAnfSubmission(scope,test.f,signal(),journal.key);
  await archiveCompletedAnfSubmission(scope,{key:journal.key,task_id:task.task_id,execution_id:task.execution_id!});
  const count=test.calls.length;
  await expect(startAnfSubmission(scope,test.f,parameters,undefined,stalePreview)).rejects.toThrow('原表准备记录');
  expect(getPendingAnfSubmission(scope)).toBeNull();expect(test.calls).toHaveLength(count);
});
it('已归档完成记录存在时，即使准备记录被旧页恢复也拒绝再消费',async()=>{
  const test=await fixture(),inspection=await prepareAnfWorkbook(scope,test.f,signal());
  const stalePreview=await previewAnfWorkbook(scope,test.f,parameters,signal(),inspection.preparation);
  const preparationKey=Object.keys(localStorage).find(key=>key.startsWith('ops-anf-workbook:'))!,saved=localStorage.getItem(preparationKey)!;
  const journal=await startAnfSubmission(scope,test.f,parameters,undefined,stalePreview);
  const task=await resumeAnfSubmission(scope,test.f,signal(),journal.key);
  await archiveCompletedAnfSubmission(scope,{key:journal.key,task_id:task.task_id,execution_id:task.execution_id!});
  localStorage.setItem(preparationKey,saved);
  await expect(startAnfSubmission(scope,test.f,parameters,undefined,stalePreview)).rejects.toThrow('已经提交完成');
  expect(getPendingAnfSubmission(scope)).toBeNull();
});

it('冻结前权限拒绝后先读回原草稿，再以同键同任务继续，不重复创建或上传',async()=>{
  const test=await fixture(),inspection=await prepareAnfWorkbook(scope,test.f,signal());
  const preview=await previewAnfWorkbook(scope,test.f,parameters,signal(),inspection.preparation);
  const journal=await startAnfSubmission(scope,test.f,parameters,undefined,preview);test.controls.rejectFreeze=true;
  await expect(resumeAnfSubmission(scope,test.f,signal(),journal.key)).rejects.toMatchObject({status:403,outcome:'NOT_APPLIED'});
  expect(getPendingAnfSubmission(scope)).toMatchObject({key:journal.key,freeze_rejected:true});
  test.controls.rejectFreeze=false;const before=test.calls.length;
  expect((await resumeAnfSubmission(scope,test.f,signal(),journal.key)).execution_id).toBe('execution-1');
  expect(test.calls.slice(before).map(call=>[call.path.split('/').at(-1),call.method])).toEqual([['workbook-preparations','GET'],['freeze','POST'],['dispatch','POST']]);
  expect(test.calls.filter(call=>call.body instanceof FormData)).toHaveLength(1);
});

async function interruptedDraft() {
  const test = await fixture();
  test.controls.loseUpload = true;
  await expect(prepareAnfWorkbook(scope,test.f,signal())).rejects.toBeTruthy();
  test.controls.loseUpload = false;
  const inspection = test.inspection();
  const preparation = {...inspection.preparation,original_state:'NOT_STAGED'};
  const lookup = {status:'FOUND',scope:inspection.scope,preparation,inspection:{...inspection,preparation},task:null};
  return {test,lookup};
}
it('明确未开始归档的草稿仅在再次读表时按原编号补传一次',async()=>{
  const {test,lookup}=await interruptedDraft();
  vi.mocked(fetch).mockResolvedValueOnce(answer(lookup));
  const result=await prepareAnfWorkbook(scope,test.f,signal());
  expect(result.preparation).toEqual({...lookup.preparation,original_state:'VERIFIED'});
  expect(vi.mocked(fetch).mock.calls.map(([,o])=>o?.method)).toEqual(['POST','GET','POST']);
  expect((vi.mocked(fetch).mock.calls[2][1]?.body as FormData).get('file')).toBe(test.f);
});
it.each(['owner','key','hash','scope','frozen','conflict','pending','unknown'])('不向不确定或不匹配的草稿补传 %s',async kind=>{
  const {test,lookup}=await interruptedDraft();
  if(kind==='owner')lookup.preparation.employee_id='other';
  if(kind==='key')lookup.preparation.key='other';
  if(kind==='hash')lookup.inspection.standard_sha256='0'.repeat(64);
  if(kind==='scope')lookup.scope={...lookup.scope,shop_id:'other'};
  if(kind==='conflict')lookup.preparation={...lookup.preparation,task_id:'other'};
  if(kind==='pending')lookup.preparation.original_state='PENDING';
  if(kind==='unknown')lookup.status='NOT_FOUND';
  vi.mocked(fetch).mockResolvedValueOnce(answer(kind==='frozen'?{...lookup,task:{}}:lookup));
  await expect(prepareAnfWorkbook(scope,test.f,signal())).rejects.toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(2);
});
it('补传后拒绝指向其他草稿的归档回执',async()=>{
  const {test,lookup}=await interruptedDraft();
  const result=test.inspection();
  result.preparation.task_id='other';
  vi.mocked(fetch).mockResolvedValueOnce(answer(lookup)).mockResolvedValueOnce(answer(result));
  await expect(prepareAnfWorkbook(scope,test.f,signal())).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('浏览器建单后关页或丢回执，再读同一文件时确认旧稿已占用才另开草稿，不重复建单',async()=>{
  const test=await fixture();
  const first=await prepareAnfWorkbook(scope,test.f,signal());
  const previous=first.preparation!;
  const fetcher=vi.mocked(fetch);
  fetcher.mockResolvedValueOnce(answer({status:'FOUND',scope:first.scope,task:null,preparation:previous,
    browser_job:true,inspection:{...first,browser_job:true}}))
    .mockImplementationOnce(async(_url,init)=>answer({...first,preparation:{...previous,
      key:new Headers(init!.headers).get('Idempotency-Key'),task_id:'new-draft'}}));
  const next=await prepareAnfWorkbook(scope,test.f,signal());
  expect(next.preparation!.task_id).toBe('new-draft');
  expect(next.preparation!.key).not.toBe(previous.key);
  expect(fetcher.mock.calls[1][0]).toContain('idempotency_key='+previous.key);
  expect(fetcher.mock.calls.map(([url,init])=>[String(url).split('?')[0].split('/').at(-1),init!.method]))
    .toEqual([['workbook-preparations','POST'],['workbook-preparations','GET'],['workbook-preparations','POST']]);
  expect(JSON.parse(localStorage.getItem(localStorage.key(0)!)!).preparation).toEqual(next.preparation);
  expect(getPendingAnfSubmission(scope)).toBeNull();
});

it.each(['missing','scope','identity','frozen'])('草稿占用标记与原稿不一致时保留旧键，不换稿或重传 %s',async issue=>{
  const test=await fixture();
  const first=await prepareAnfWorkbook(scope,test.f,signal());
  const stored=localStorage.getItem(localStorage.key(0)!);
  const lookup={status:'FOUND',scope:issue==='scope'?{}:first.scope,task:issue==='frozen'?{}:null,
    preparation:issue==='identity'?{}:first.preparation,browser_job:true,
    inspection:issue==='missing'?first:{...first,browser_job:true}};
  vi.mocked(fetch).mockResolvedValueOnce(answer(lookup));
  await expect(prepareAnfWorkbook(scope,test.f,signal())).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(localStorage.getItem(localStorage.key(0)!)).toBe(stored);
});

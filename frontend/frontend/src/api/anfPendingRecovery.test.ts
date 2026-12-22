import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {anfCanonical,type AnfScope} from './anfReview';
import {findAnfSubmissionForTask,reconcileAnfSubmission,type AnfSubmission} from './anfReviewSubmission';

const scope:AnfScope={employee_id:'owner',brand_id:'e4df136a99874a164cf5910e8f8921c9',application_id:'p4-anf-hco-review',shop_id:'ANF0S01'};
const {brand_id,application_id,shop_id}=scope;
const responseScope={brand_id,application_id,shop_id,brand:'ANF'};
const key='ops-anf-review:'+JSON.stringify([scope.employee_id,brand_id,application_id,shop_id]);
const workbook='ops-anf-workbook:'+anfCanonical(scope);
const file={name:'plan.xlsx',size:12,sha256:'a'.repeat(64)};
const parameters={activity_id:'P123',sheets:['current'],filters:[],product_source:'DATA_QUERY' as const};
const body={brand_id,application_id,shop_id,tool:'anf',operation:'activity_review',standard_sha256:file.sha256,parameters} as const;
const preparation={key:'original',task_id:'task',employee_id:'owner',original_state:'VERIFIED' as const};
const journal:AnfSubmission={version:1,key:'original',scope,file,body,phase:'COMPLETE',task_id:'task',task_revision:2,
  execution_id:'run',attempted:{create:true,upload:true,dispatch:true}};
const task={...scope,...body,brand:'ANF',task_id:'task',execution_id:'run',state:'COMPLETED',revision:3,pilot:1,
  execution_contract:'af-hco-review-v1',file_archive:{state:'PENDING',output:{state:'NOT_STAGED',files:[]},
    inputs:{state:'VERIFIED',files:[{...file,object_id:'original',role:'frozen_plan_source',operation_id:'op',file_id:'file',mime:'application/octet-stream'}]}}};
const answer=(data:unknown)=>new Response(JSON.stringify(data));
const check=()=>reconcileAnfSubmission(scope,new AbortController().signal);
beforeEach(()=>{
  localStorage.setItem(key,JSON.stringify(journal));
  vi.stubGlobal('navigator',{locks:{request:async (_:string,_options:unknown,callback:(lock:object)=>unknown)=>callback({})}});
  vi.stubGlobal('fetch',vi.fn());
});
afterEach(()=>{
  expect(vi.mocked(fetch).mock.calls.every(([,options])=>options?.method==='GET')).toBe(true);
  localStorage.clear();vi.unstubAllGlobals();vi.restoreAllMocks();
});

it.each([['COMPLETED','clear'],['FAILED','clear'],['INCOMPLETE','clear'],['CANCELLED','clear'],
  ['QUEUED','queued'],['RUNNING','active'],['ARCHIVE_PENDING','active'],['UNKNOWN','unknown']])('旧记录按原键与执行查回 %s',async(state,result)=>{
  vi.mocked(fetch).mockResolvedValueOnce(answer({status:'FOUND',scope:responseScope,task:{...task,state}}))
    .mockResolvedValueOnce(answer({...task,state}));
  expect(await check()).toBe(result);
  expect(localStorage.getItem(key)).toBe(result==='clear'?null:JSON.stringify(journal));
  expect(findAnfSubmissionForTask(scope,'task','run')).toEqual(journal);
});
it.each([{employee_id:'other'},{shop_id:'other'},{task_id:'other'},{execution_id:'other'},{revision:2}])('两次回读不符保留原记录 %o',async patch=>{
  vi.mocked(fetch).mockResolvedValueOnce(answer({status:'FOUND',scope:responseScope,task})).mockResolvedValueOnce(answer({...task,...patch}));
  expect(await check()).toBe('unknown');
  expect(localStorage.getItem(key)).toBe(JSON.stringify(journal));
});
it.each([true,false])('定时排期生效后登记前断开，保留同一任务供确认，排期回执已保存 %s',async received=>{
  const scheduled_for='2035-01-02T02:00:00.000Z',schedule_id='schedule';
  const saved={...journal,scheduled_for,phase:received?'COMPLETE':'SCHEDULE_PENDING',
    execution_id:received?'run':undefined,schedule_id:received?schedule_id:undefined,
    attempted:{create:true,upload:true,dispatch:false,schedule:true}};
  localStorage.setItem(key,JSON.stringify(saved));
  const scheduled={...task,scheduled_for,schedule_id,schedule_status:'SCHEDULED',state:'SCHEDULED'};
  vi.mocked(fetch).mockResolvedValueOnce(answer({status:'FOUND',scope:responseScope,task:scheduled}))
    .mockResolvedValueOnce(answer(scheduled));
  expect(await check()).toBe('queued');
  expect(localStorage.getItem(key)).toBe(JSON.stringify(saved));
});
it.each(['EXPIRED','AUTH_EXPIRED','QUEUED'])('旧原件已不可用，按原执行编号核对本人派发 %s',async state=>{
  vi.mocked(fetch).mockResolvedValueOnce(answer({status:'NOT_FOUND',scope:responseScope,task:null}))
    .mockResolvedValueOnce(answer({state,module_id:'P4',brand_id,application_id,task_id:'task',execution_id:'run'}))
    .mockResolvedValueOnce(answer({employee_id:scope.employee_id,status:'ACTIVE'}));
  expect(await check()).toBe(state==='EXPIRED'?'clear':'unknown');
  expect(localStorage.getItem(key)).toBe(state==='EXPIRED'?null:JSON.stringify(journal));
  expect(findAnfSubmissionForTask(scope,'task','run')).toEqual(journal);
});
it('浏览器原任务已完成，保存历史并释放旧原表',async()=>{
  const saved={...journal,execution_device:'browser',preparation:{...preparation,preview_sha256:'b'.repeat(64)}};
  localStorage.setItem(key,JSON.stringify(saved));
  localStorage.setItem(workbook,JSON.stringify({scope,file,key:journal.key,preparation,attempted:true}));
  const completed={...task,execution_device:'browser'};
  vi.mocked(fetch).mockResolvedValueOnce(answer({status:'FOUND',scope:responseScope,task:completed}))
    .mockResolvedValueOnce(answer(completed));
  expect(await check()).toBe('clear');
  expect(findAnfSubmissionForTask(scope,'task','run')).toEqual(saved);
  expect(localStorage.getItem(key)).toBeNull();
  expect(localStorage.getItem(workbook)).toBeNull();
});
it.each(['draft','frozen','browser','uncertain','rejected','mismatch'])('已上传原表仅归档明确未建单草稿 %s',async kind=>{
  const draft={...journal,phase:'FREEZE_PENDING',preparation:{...preparation,preview_sha256:'b'.repeat(64)},
    execution_id:undefined,task_revision:undefined,attempted:{create:['uncertain','rejected'].includes(kind),upload:false,dispatch:false},
    freeze_rejected:kind==='rejected'?true:undefined};
  localStorage.setItem(key,JSON.stringify(draft));
  localStorage.setItem(workbook,JSON.stringify({scope,file,key:journal.key,preparation,attempted:true}));
  const inspection={scope:responseScope,preparation,file_name:file.name,file_size:file.size,standard_sha256:kind==='mismatch'?'x':file.sha256};
  vi.mocked(fetch).mockResolvedValueOnce(answer({status:'FOUND',scope:responseScope,preparation,inspection,
    task:kind==='frozen'?task:null,browser_job:kind==='browser'?true:undefined}));
  const cleared=['draft','rejected'].includes(kind);
  expect(await check()).toBe(cleared?'clear':'unknown');
  expect(localStorage.getItem(key+(cleared?':unsubmitted:original':''))).toBe(JSON.stringify(draft));
  expect(localStorage.getItem(workbook)===null).toBe(cleared);
});

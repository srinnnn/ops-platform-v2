import {webcrypto} from 'node:crypto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {prepareReviewTask,confirmReviewTask,readReviewSubmission} from './reviewTaskSubmission';
import {saveExecutionName} from '../api/executionNames';
const csrf=vi.hoisted(()=>({value:'synthetic-csrf'}));
vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:()=>csrf.value}));
vi.mock('../api/executionNames',async original=>({...await original<typeof import('../api/executionNames')>(),saveExecutionName:vi.fn()}));
const scope={employee_id:'owner',brand_id:'44fb5b8cf9f4700a8ca57bd06605377e',application_id:'p4-columbia-review',shop_id:'synthetic-shop'};
const task={...scope,task_id:'a'.repeat(32),standard_sha256:'b'.repeat(64),state:'PREPARED',file_archive:{inputs:{state:'VERIFIED'}}};
beforeEach(()=>{localStorage.clear();csrf.value='synthetic-csrf';vi.stubGlobal('crypto',webcrypto);Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_k:unknown,_o:unknown,fn:(lock:object)=>unknown)=>fn({})}});});
afterEach(()=>{vi.unstubAllGlobals();vi.resetAllMocks();});
const modes=[null,'2099-01-01T08:00:00.000Z'];
it.each(modes)('403及本地CSRF拒绝后仅服务端NOT_APPLIED允许继续同任务：due=%s',async due=>{
  const create=vi.fn(async()=>task);await prepareReviewTask(scope,{}, {taskName:'原任务',plannedTime:due},create,new AbortController().signal);
  let posts=0,deny=true;
  const path='/api/p4/v1/tasks/'+task.task_id+(due?'/schedule':'/dispatch');
  vi.stubGlobal('fetch',vi.fn(async(url:string,options?:RequestInit)=>{
    if(options?.method==='POST'){
      expect(url).toBe(path);posts++;
      expect(options.body).toBe(due?JSON.stringify({due_at:due}):undefined);
      if(deny)return Response.json({detail:'PERMISSION_DENIED'},{status:403});
      return Response.json({...task,execution_id:'original-eid',...(due?{schedule_id:'original-sid',scheduled_for:due}:{}),state:due?'SCHEDULED':'QUEUED'});
    }
    return Response.json({...task,execution_rejection:{outcome:'NOT_APPLIED',code:'NOT_SUBMITTED'}});
  }));
  csrf.value='';await expect(confirmReviewTask(scope,task,new AbortController().signal)).rejects.toThrow();expect(posts).toBe(0);
  csrf.value='synthetic-csrf';await expect(confirmReviewTask(scope,task,new AbortController().signal)).rejects.toThrow();expect(posts).toBe(1);
  deny=false;await confirmReviewTask(scope,task,new AbortController().signal);
  expect(posts).toBe(2);expect(create).toHaveBeenCalledTimes(1);
  expect(saveExecutionName).toHaveBeenCalledWith('owner','original-eid',expect.anything(),expect.anything());
});
it.each(modes)('预发abort不写attempted，恢复仍为同task/due：%s',async due=>{
  await prepareReviewTask(scope,{}, {taskName:'原任务',plannedTime:due},async()=>task,new AbortController().signal);
  const first=new AbortController();let abort=true,posts=0;
  vi.stubGlobal('fetch',vi.fn(async(_url:string,options?:RequestInit)=>{
    if(options?.method==='POST'){posts++;return Response.json({...task,execution_id:'same-eid',...(due?{schedule_id:'sid',scheduled_for:due}:{} )});}
    if(abort)first.abort();
    return Response.json({...task,execution_rejection:{outcome:'NOT_APPLIED',code:'NOT_SUBMITTED'}});
  }));
  await expect(confirmReviewTask(scope,task,first.signal)).rejects.toThrow();
  expect(posts).toBe(0);expect(readReviewSubmission(scope)?.attempted).toBe(false);
  abort=false;await confirmReviewTask(scope,task,new AbortController().signal);expect(posts).toBe(1);
});
it.each([
  undefined,{outcome:'UNKNOWN',code:'NOT_SUBMITTED'},{outcome:'NOT_APPLIED',code:'UNTRUSTED_CODE'},
  {outcome:'NOT_APPLIED',code:'NOT_SUBMITTED',due_at:'2099-01-02T08:00:00.000Z'},
])('网络未知后，缺失/未知/错时间事实均不得重发：%j',async rejection=>{
  const due='2099-01-01T08:00:00.000Z';await prepareReviewTask(scope,{}, {taskName:'原任务',plannedTime:due},async()=>task,new AbortController().signal);
  let posts=0;
  vi.stubGlobal('fetch',vi.fn(async(_url:string,options?:RequestInit)=>{
    if(options?.method==='POST'){posts++;throw TypeError('synthetic network unknown');}
    return Response.json({...task,...(rejection?{execution_rejection:rejection}:{})});
  }));
  await expect(confirmReviewTask(scope,task,new AbortController().signal)).rejects.toThrow('network unknown');
  await expect(confirmReviewTask(scope,task,new AbortController().signal)).rejects.toThrow('尚未确认');
  expect(posts).toBe(1);expect(saveExecutionName).not.toHaveBeenCalled();
});
it.each([
  {scheduled_for:'2099-01-01T08:00:00.000Z',execution_rejection:{outcome:'NOT_APPLIED',code:'NOT_SUBMITTED'}},
  {execution_rejection:{outcome:'NOT_APPLIED',code:'NOT_SUBMITTED',due_at:'2099-01-01T08:00:00.000Z'}},
  {execution_rejection:{outcome:'NOT_APPLIED',code:'PERMISSION_DENIED'}},
])('只缺一处服务排期或已提交拒绝缺时间时不得重发：%j',async facts=>{
  const due='2099-01-01T08:00:00.000Z';await prepareReviewTask(scope,{}, {taskName:'原任务',plannedTime:due},async()=>task,new AbortController().signal);
  let posts=0;
  vi.stubGlobal('fetch',vi.fn(async(_url:string,options?:RequestInit)=>{
    if(options?.method==='POST'){posts++;throw TypeError('synthetic network unknown');}
    return Response.json({...task,...facts});
  }));
  await expect(confirmReviewTask(scope,task,new AbortController().signal)).rejects.toThrow('network unknown');
  await expect(confirmReviewTask(scope,task,new AbortController().signal)).rejects.toThrow('尚未确认');
  expect(posts).toBe(1);expect(saveExecutionName).not.toHaveBeenCalled();
});
it.each([
  {state:'RUNNING'}, {file_archive:{inputs:{state:'PENDING'}}}, {schedule_id:'unexpected-schedule'},
  {scheduled_for:'2099-01-02T08:00:00Z'},
])('即使HTTP明确403，准备状态/归档/排期事实不符也不能重发：%j',async wrong=>{
  const due='2099-01-01T08:00:00.000Z';await prepareReviewTask(scope,{}, {taskName:'原任务',plannedTime:due},async()=>task,new AbortController().signal);
  let posts=0;
  vi.stubGlobal('fetch',vi.fn(async(_url:string,options?:RequestInit)=>{
    if(options?.method==='POST'){posts++;return Response.json({detail:'PERMISSION_DENIED'},{status:403});}
    return Response.json({...task,scheduled_for:due,...wrong,execution_rejection:{outcome:'NOT_APPLIED',code:'PERMISSION_DENIED',due_at:due}});
  }));
  await expect(confirmReviewTask(scope,task,new AbortController().signal)).rejects.toThrow();
  await expect(confirmReviewTask(scope,task,new AbortController().signal)).rejects.toThrow('尚未确认');expect(posts).toBe(1);
});
it('Core已记录拒绝与等价时区时间只恢复原定时请求，不换task或due',async()=>{
  const due='2099-01-01T08:00:00.000Z';await prepareReviewTask(scope,{}, {taskName:'原任务',plannedTime:due},async()=>task,new AbortController().signal);
  let posts=0;
  vi.stubGlobal('fetch',vi.fn(async(_url:string,options?:RequestInit)=>{
    if(options?.method==='POST'){
      posts++;if(posts===1)return Response.json({detail:'PERMISSION_DENIED'},{status:403});
      expect(options.body).toBe(JSON.stringify({due_at:due}));
      return Response.json({...task,execution_id:'original-eid',schedule_id:'original-sid',scheduled_for:due});
    }
    return Response.json({...task,scheduled_for:'2099-01-01T16:00:00+08:00',execution_rejection:{outcome:'NOT_APPLIED',code:'PERMISSION_DENIED',due_at:'2099-01-01T16:00:00+08:00'}});
  }));
  await expect(confirmReviewTask(scope,task,new AbortController().signal)).rejects.toThrow();
  await confirmReviewTask(scope,task,new AbortController().signal);expect(posts).toBe(2);
});

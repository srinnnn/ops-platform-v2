import {webcrypto} from 'node:crypto';
import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {archiveLegacyBape,BapeMappingNotCreated,BapeOriginalSubmission,prepareReviewTask,readReviewSubmission} from './reviewTaskSubmission';
import {reviewRequest} from './reviewEnrollment';

vi.mock('./reviewEnrollment',async original=>({...await original<typeof import('./reviewEnrollment')>(),reviewRequest:vi.fn()}));
const scope={employee_id:'owner',brand_id:'b3fcfcc319ba669fae2a92780cc62601',application_id:'p4-bape-price-verification',shop_id:'22'};
const input={sha256:'a'.repeat(64),mapping:'{"price_column":2}'};
const flow={taskName:'本次核价',plannedTime:null,bapeBrowser:'c'.repeat(32)+':'+'d'.repeat(32)+':1'};
const task={...scope,task_id:'b'.repeat(32),standard_sha256:input.sha256,state:'PREPARED',export_confirmed:true};
const create=vi.fn(async(_key:string)=>task);
const signal=()=>new AbortController().signal;
const lookup=vi.mocked(reviewRequest);
const submit=()=>prepareReviewTask(scope,input,flow,create,signal());

beforeEach(async()=>{
  localStorage.clear();
  vi.stubGlobal('crypto',webcrypto);
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_:unknown,_options:unknown,fn:(lock:object)=>unknown)=>fn({})}});
  await expect(prepareReviewTask(scope,{...input,mapping:'{}'},{taskName:'历史员工机核价',plannedTime:null},
    async()=>{throw Error('回执中断');},signal())).rejects.toThrow('回执中断');
});
afterEach(()=>{vi.unstubAllGlobals();vi.clearAllMocks();localStorage.clear();});
function receipt(){
  return {...scope,idempotency_key:readReviewSubmission(scope)!.key,state:'NOT_FOUND',task_id:null};
}

it('原键精确查无后沿用该键，提交一次并保留新浏览器绑定',async()=>{
  const prior=readReviewSubmission(scope)!;
  lookup.mockResolvedValueOnce(receipt());
  await expect(submit()).resolves.toEqual(task);
  const {brand_id,application_id,shop_id}=scope;
  const query=new URLSearchParams({brand_id,application_id,shop_id,idempotency_key:prior.key});
  expect(lookup).toHaveBeenCalledExactlyOnceWith('bape/price-verifications/submission?'+query,expect.anything());
  expect(create).toHaveBeenCalledExactlyOnceWith(prior.key);
  expect(readReviewSubmission(scope)).toMatchObject({key:prior.key,task_id:task.task_id,bapeBrowser:flow.bapeBrowser});
  await expect(submit()).rejects.toThrow('已有原提交');
  expect(create).toHaveBeenCalledTimes(1);
});
it('历史原单命中只关联原任务，刷新后仍返回同一原单，不补授浏览器权限',async()=>{
  const prior=readReviewSubmission(scope)!;
  lookup.mockResolvedValueOnce({...receipt(),state:'FOUND',task_id:task.task_id});
  await expect(submit()).rejects.toBeInstanceOf(BapeOriginalSubmission);
  await expect(submit()).rejects.toMatchObject({taskId:task.task_id});
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(create).not.toHaveBeenCalled();
  expect(readReviewSubmission(scope)).toEqual({...prior,task_id:task.task_id,legacyBapeLinked:true});
});
it.each([{state:'UNKNOWN'},{state:'FOUND'},{state:'FOUND',task_id:'malformed'},{task_id:task.task_id},
  {idempotency_key:'other'},{employee_id:'other'},{brand_id:'other'},{shop_id:'23'},{application_id:'other'}])(
  '未能核对原单 %j 时不改写旧记录、不重发',async fields=>{
    const prior=readReviewSubmission(scope);
    lookup.mockResolvedValueOnce({...receipt(),...fields});
    await expect(submit()).rejects.toThrow('提交结果待确认');
    expect(create).not.toHaveBeenCalled();
    expect(readReviewSubmission(scope)).toEqual(prior);
  });
it('查单中断或另一页面已补回任务号时不重放',async()=>{
  const prior=readReviewSubmission(scope)!;
  lookup.mockRejectedValueOnce(Error('超时'));
  await expect(submit()).rejects.toThrow('提交结果待确认');
  expect(readReviewSubmission(scope)).toEqual(prior);
  const updated={...prior,task_id:task.task_id};
  lookup.mockImplementationOnce(async()=>{
    localStorage.setItem(localStorage.key(0)!,JSON.stringify(updated));
    return receipt();
  });
  await expect(submit()).rejects.toThrow('提交结果待确认');
  expect(create).not.toHaveBeenCalled();
  expect(readReviewSubmission(scope)).toEqual(updated);
});
it('查无后本次选列被拒绝不删除旧记录或丢失原键',async()=>{
  const prior=readReviewSubmission(scope);
  lookup.mockResolvedValueOnce(receipt());
  create.mockRejectedValueOnce(new BapeMappingNotCreated('选列错误'));
  await expect(submit()).rejects.toThrow('选列错误');
  expect(readReviewSubmission(scope)).toEqual(prior);
});
it('查无后回执中断不允许换机重发',async()=>{
  const prior=readReviewSubmission(scope)!;
  lookup.mockResolvedValueOnce(receipt());
  create.mockRejectedValueOnce(Error('中断'));
  await expect(submit()).rejects.toThrow('中断');
  await expect(prepareReviewTask(scope,input,{...flow,bapeBrowser:flow.bapeBrowser+'2'},create,signal())).rejects.toThrow('采集浏览器已变化');
  expect(create).toHaveBeenCalledExactlyOnceWith(prior.key);
  expect(lookup).toHaveBeenCalledTimes(1);
});
it('仅将本人店22已查回且终态确认的历史单转存到原任务，不反复拦截下一次核价',async()=>{
  const prior=readReviewSubmission(scope)!;
  lookup.mockResolvedValueOnce({...receipt(),state:'FOUND',task_id:task.task_id});
  await expect(submit()).rejects.toBeInstanceOf(BapeOriginalSubmission);
  const linked=readReviewSubmission(scope);
  const completed={...task,tool:'bape',operation:'price_review',state:'COMPLETED',execution_id:'previous',export_confirmed:false};
  for(const fields of [{state:'UNKNOWN'},{state:'RUNNING'},{task_id:'other'},{shop_id:'23'},{employee_id:'other'},
    {brand_id:'other'},{operation:'other'},{execution_id:undefined}]){
    await archiveLegacyBape({...completed,...fields},signal());
    expect(readReviewSubmission(scope)).toEqual(linked);
  }
  await archiveLegacyBape(completed,signal());
  expect(readReviewSubmission(scope)).toBeNull();
  expect(readReviewSubmission(scope,task.task_id)).toMatchObject({...prior,execution_id:'previous',task_id:task.task_id});
  expect(create).not.toHaveBeenCalled();
  create.mockResolvedValueOnce({...task,task_id:'f'.repeat(32)});
  await submit();
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0]).not.toBe(prior.key);
});
it.each([true,false])('建单回执丢失，同机刷新必须先查原键并核对详情，不重放创建，迁移 %s',async migrated=>{
  if(migrated)lookup.mockResolvedValueOnce(receipt());
  else localStorage.clear();
  create.mockRejectedValueOnce(Error('中断'));
  await expect(submit()).rejects.toThrow('中断');
  const active=readReviewSubmission(scope);
  const prior=active!;
  lookup.mockRejectedValueOnce(Error('查单超时'));
  await expect(submit()).rejects.toThrow('提交结果待确认');
  const found={...receipt(),state:'FOUND',task_id:task.task_id};
  const detail={...task,tool:'bape',operation:'price_review'};
  lookup.mockResolvedValueOnce(found).mockResolvedValueOnce({...detail,standard_sha256:'1'.repeat(64)});
  await expect(submit()).rejects.toThrow('提交结果待确认');
  expect(readReviewSubmission(scope)).toEqual(active);
  lookup.mockResolvedValueOnce(found).mockResolvedValueOnce(detail);
  await expect(submit()).resolves.toEqual(detail);
  expect(lookup).toHaveBeenLastCalledWith('bape/price-verifications/'+task.task_id,expect.anything());
  expect(readReviewSubmission(scope)).toMatchObject({key:prior.key,task_id:task.task_id,bapeBrowser:flow.bapeBrowser});
  expect(create).toHaveBeenCalledExactlyOnceWith(prior.key);
});

it.each(['NOT_STAGED','PENDING'])('仅沿原单补传中断的原表，回执丢失仍以读回为准 %s',async state=>{
  lookup.mockResolvedValueOnce(receipt());
  create.mockRejectedValueOnce(Error('中断'));
  await expect(submit()).rejects.toThrow('中断');
  const prior=readReviewSubmission(scope);
  const found={...receipt(),state:'FOUND',task_id:task.task_id};
  const detail={...task,tool:'bape',operation:'price_review'};
  const awaiting={...detail,state:'AWAITING_ORIGINAL',file_archive:{inputs:{state}}};
  const restore=vi.fn(async(_id:string)=>{throw Error('补传回执中断');});
  const retry=()=>prepareReviewTask(scope,input,flow,create,signal(),undefined,restore);
  lookup.mockResolvedValueOnce(found).mockResolvedValueOnce({...awaiting,execution_id:'existing'});
  await expect(retry()).rejects.toThrow();
  expect(restore).not.toHaveBeenCalled();
  lookup.mockResolvedValueOnce(found).mockResolvedValueOnce(awaiting).mockResolvedValueOnce(awaiting);
  await expect(retry()).rejects.toThrow('提交结果待确认');
  expect(readReviewSubmission(scope)).toEqual(prior);
  const verified={...detail,file_archive:{inputs:{state:'VERIFIED'}}};
  lookup.mockResolvedValueOnce(found).mockResolvedValueOnce(awaiting).mockResolvedValueOnce(verified);
  await expect(retry()).resolves.toEqual(verified);
  expect(restore.mock.calls).toEqual([[task.task_id],[task.task_id]]);
  expect(readReviewSubmission(scope)?.task_id).toBe(task.task_id);
  expect(create).toHaveBeenCalledTimes(1);
});

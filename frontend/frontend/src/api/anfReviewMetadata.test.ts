import {webcrypto} from 'node:crypto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {saveExecutionName} from './executionNames';
import {saveTaskNotification} from './taskNotifications';
import {prepareAnfTaskMetadata,readAnfTaskMetadata,confirmAnfTaskMetadata,renewUnappliedAnfMetadata,reviseUnsubmittedAnfReminder} from './anfReviewMetadata';
import {ApiError} from './core';
import {readAnfTask} from './anfReview';
import {getOperation} from './operations';
import {TaskStepNotApplied} from './taskStepFailure';
import type {AnfScope} from './anfReview';

vi.mock('./executionNames',async original=>({...await original<typeof import('./executionNames')>(),saveExecutionName:vi.fn()}));
vi.mock('./taskNotifications',async original=>({...await original<typeof import('./taskNotifications')>(),saveTaskNotification:vi.fn()}));
vi.mock('./operations',()=>({getOperation:vi.fn()}));
vi.mock('./anfReview',async original=>({...await original<typeof import('./anfReview')>(),readAnfTask:vi.fn()}));
const scope:AnfScope={employee_id:'fixture-owner',brand_id:'e4df136a99874a164cf5910e8f8921c9',application_id:'p4-anf-hco-review',shop_id:'ANF0S01'};
const key=webcrypto.randomUUID();
beforeEach(()=>{
  localStorage.clear();vi.stubGlobal('crypto',webcrypto);
  vi.stubGlobal('navigator',{locks:{request:async (_name:string,_options:unknown,run:(lock:object)=>Promise<unknown>)=>run({})}});
  vi.mocked(saveExecutionName).mockReset();vi.mocked(saveTaskNotification).mockReset();vi.mocked(getOperation).mockReset();
});
afterEach(()=>{localStorage.clear();vi.unstubAllGlobals();vi.restoreAllMocks();});

it('排期提前时显式确认新提醒，保留接收人与原未提交操作号，再确认同一执行',async()=>{
  const first=await prepareAnfTaskMetadata(scope,key,'AF复查',{enabled:true,kind:'person',recipient_id:'cd2a1cb3-aa2d-4a52-87b2-145729f13ef9',remind_at:'2035-01-09T02:00:00Z'});
  vi.mocked(readAnfTask).mockResolvedValue({schedule_rejection:{outcome:'NOT_APPLIED',due_at:'2035-01-10T02:00:00Z',code:'REVIEW_SCHEDULE_OUTSIDE_BINDING'}} as never);
  vi.mocked(getOperation).mockRejectedValue(new ApiError(404,'RESOURCE_NOT_FOUND'));
  const changed=await reviseUnsubmittedAnfReminder(scope,key,'task','2035-01-10T02:00:00Z','2035-01-03T02:00:00Z','2035-01-03T01:00:00Z',new AbortController().signal);
  expect(changed.notification).toEqual({...first.notification,preference:{...first.notification!.preference,remind_at:'2035-01-03T01:00:00.000Z'}});
  await confirmAnfTaskMetadata(scope,key,'same-execution',new AbortController().signal);
  expect(saveTaskNotification).toHaveBeenCalledWith(scope.employee_id,'same-execution',changed.notification,expect.any(AbortSignal));
});
it.each(['PENDING','UNKNOWN','COMMITTED','NOT_APPLIED'])('原提醒操作已有回执%s时不覆盖其正文或换键',async state=>{
  const first=await prepareAnfTaskMetadata(scope,key,'AF复查',{enabled:true,kind:'person',recipient_id:'cd2a1cb3-aa2d-4a52-87b2-145729f13ef9',remind_at:'2035-01-09T02:00:00Z'});
  vi.mocked(readAnfTask).mockResolvedValue({schedule_rejection:{outcome:'NOT_APPLIED',due_at:'2035-01-10T02:00:00Z',code:'REVIEW_SCHEDULE_OUTSIDE_BINDING'}} as never);
  vi.mocked(getOperation).mockResolvedValue({state} as never);
  await expect(reviseUnsubmittedAnfReminder(scope,key,'task','2035-01-10T02:00:00Z','2035-01-03T02:00:00Z','2035-01-03T01:00:00Z',new AbortController().signal)).rejects.toThrow();
  expect(readAnfTaskMetadata(scope,key)).toEqual(first);expect(saveTaskNotification).not.toHaveBeenCalled();
});
it('不静默沿用新计划之外的旧提醒，非法时间不改设置',async()=>{
  const first=await prepareAnfTaskMetadata(scope,key,'AF复查',{enabled:true,kind:'person',recipient_id:'cd2a1cb3-aa2d-4a52-87b2-145729f13ef9',remind_at:'2035-01-09T02:00:00Z'});
  await expect(reviseUnsubmittedAnfReminder(scope,key,'task','2035-01-10T02:00:00Z','2035-01-03T02:00:00Z','2035-01-09T02:00:00Z',new AbortController().signal)).rejects.toThrow('不能晚于');
  expect(readAnfTaskMetadata(scope,key)).toEqual(first);expect(saveTaskNotification).not.toHaveBeenCalled();
});

it('在业务请求前保存并读回原操作键，重新进入不能覆盖首次设置',async ()=>{
  const first=await prepareAnfTaskMetadata(scope,key,'AF 商品复查');
  expect(readAnfTaskMetadata(scope,key)).toEqual(first);
  const again=await prepareAnfTaskMetadata(scope,key,'另一个名称');
  expect(again).toEqual(first);expect(vi.mocked(saveExecutionName)).not.toHaveBeenCalled();
  await confirmAnfTaskMetadata(scope,key,'fixture-execution',new AbortController().signal);
  expect(saveExecutionName).toHaveBeenCalledWith(scope.employee_id,'fixture-execution',first.name,expect.any(AbortSignal));
  expect(saveTaskNotification).not.toHaveBeenCalled();
});
it('原操作结果未知时保留同一设置与原键，不继续后续通知',async ()=>{
  const first=await prepareAnfTaskMetadata(scope,key,'AF 商品复查');
  vi.mocked(saveExecutionName).mockRejectedValueOnce(new Error('unknown'));
  await expect(confirmAnfTaskMetadata(scope,key,'fixture-execution',new AbortController().signal)).rejects.toThrow('unknown');
  expect(readAnfTaskMetadata(scope,key)).toEqual(first);expect(saveTaskNotification).not.toHaveBeenCalled();
  await confirmAnfTaskMetadata(scope,key,'fixture-execution',new AbortController().signal);
  expect(vi.mocked(saveExecutionName).mock.calls[1][2]).toEqual(first.name);
});
it('存储未确认或浏览器锁不可用时不会执行任何Core写入',async ()=>{
  vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw new Error('full');});
  await expect(prepareAnfTaskMetadata(scope,key,'AF 商品复查')).rejects.toThrow();
  expect(saveExecutionName).not.toHaveBeenCalled();
  vi.stubGlobal('navigator',{});
  await expect(prepareAnfTaskMetadata(scope,key,'AF 商品复查')).rejects.toThrow('Chrome');
});
it('拒绝错员工或损坏的首次设置，不从当前表单新生成操作号代替',async ()=>{
  await prepareAnfTaskMetadata(scope,key,'AF 商品复查');
  const storage=localStorage.key(0)!;
  const first=JSON.parse(localStorage.getItem(storage)!);first.scope.employee_id='other';localStorage.setItem(storage,JSON.stringify(first));
  expect(()=>readAnfTaskMetadata(scope,key)).toThrow('不符');
  await expect(prepareAnfTaskMetadata(scope,key,'AF 商品复查')).rejects.toThrow('不符');
  expect(saveExecutionName).not.toHaveBeenCalled();
});
it('取消后的核对不执行Core写入',async ()=>{
  await prepareAnfTaskMetadata(scope,key,'AF 商品复查');
  const stop=new AbortController();stop.abort();
  await expect(confirmAnfTaskMetadata(scope,key,'fixture-execution',stop.signal)).rejects.toThrow();
  expect(saveExecutionName).not.toHaveBeenCalled();
});
it.each(['name','notification'] as const)('权威未应用只重登记原任务的一个设置，保留其余原意：%s',async step=>{
  const first=await prepareAnfTaskMetadata(scope,key,'AF 商品复查',{enabled:true,kind:'person',recipient_id:'cd2a1cb3-aa2d-4a52-87b2-145729f13ef9'});
  const field=step==='name'?'name':'notification';
  const failed=first[field]!;
  vi.mocked(getOperation).mockResolvedValue({operation_id:failed.operationId,state:'NOT_APPLIED',operation_type:step==='name'?'execution.display-name.update':'task-notification.create'} as never);
  const renewed=await renewUnappliedAnfMetadata(scope,key,new TaskStepNotApplied(step,failed.operationId),new AbortController().signal);
  expect(renewed.submissionKey).toBe(key);expect(renewed.scope).toEqual(scope);
  expect(renewed[field]!.operationId).not.toBe(failed.operationId);
  expect(renewed[field]!.idempotencyKey).not.toBe(failed.idempotencyKey);
  expect(renewed[step==='name'?'notification':'name']).toEqual(first[step==='name'?'notification':'name']);
  expect(renewed.name.display_name).toBe(first.name.display_name);expect(renewed.notification?.preference).toEqual(first.notification?.preference);
  expect(readAnfTaskMetadata(scope,key)).toEqual(renewed);expect(saveExecutionName).not.toHaveBeenCalled();
});
it.each(['PENDING','UNKNOWN','COMMITTED'])('非未应用状态不可换原操作键：%s',async state=>{
  const first=await prepareAnfTaskMetadata(scope,key,'AF 商品复查');
  vi.mocked(getOperation).mockResolvedValue({state,operation_type:'execution.display-name.update'} as never);
  await expect(renewUnappliedAnfMetadata(scope,key,new TaskStepNotApplied('name',first.name.operationId),new AbortController().signal)).rejects.toThrow('尚未确认');
  expect(readAnfTaskMetadata(scope,key)).toEqual(first);
});
it('未应用重登记不能绕过原操作校验、持久化失败或取消',async ()=>{
  const first=await prepareAnfTaskMetadata(scope,key,'AF 商品复查');
  await expect(renewUnappliedAnfMetadata(scope,key,new TaskStepNotApplied('name','wrong'),new AbortController().signal)).rejects.toThrow('不符');
  expect(getOperation).not.toHaveBeenCalled();
  vi.mocked(getOperation).mockResolvedValue({state:'NOT_APPLIED',operation_type:'execution.display-name.update'} as never);
  const stop=new AbortController();stop.abort();
  await expect(renewUnappliedAnfMetadata(scope,key,new TaskStepNotApplied('name',first.name.operationId),stop.signal)).rejects.toThrow();
  expect(readAnfTaskMetadata(scope,key)).toEqual(first);
  vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw new Error('full');});
  await expect(renewUnappliedAnfMetadata(scope,key,new TaskStepNotApplied('name',first.name.operationId),new AbortController().signal)).rejects.toThrow('full');
  expect(readAnfTaskMetadata(scope,key)).toEqual(first);expect(saveExecutionName).not.toHaveBeenCalled();
});

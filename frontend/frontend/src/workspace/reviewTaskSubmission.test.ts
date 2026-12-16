import {webcrypto} from 'node:crypto';
import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {BapeMappingRejected,prepareReviewTask,confirmReviewTask,readReviewSubmission,reviewSettingsConfirmed,renewReviewSetting,type ReviewTask} from './reviewTaskSubmission';
import {reviewRequest} from './reviewEnrollment';
import {saveExecutionName} from '../api/executionNames';
import {ApiError,coreRequest} from '../api/core';
import {saveTaskNotification,readTaskNotification} from '../api/taskNotifications';
import {getOperation,listOperations,openOperations} from '../api/operations';
import {TaskStepNotApplied} from '../api/taskStepFailure';
vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
vi.mock('./reviewEnrollment',async original=>({...await original<typeof import('./reviewEnrollment')>(),reviewRequest:vi.fn()}));
vi.mock('../api/executionNames',async original=>({...await original<typeof import('../api/executionNames')>(),saveExecutionName:vi.fn()}));
vi.mock('../api/taskNotifications',async original=>({...await original<typeof import('../api/taskNotifications')>(),saveTaskNotification:vi.fn(),readTaskNotification:vi.fn()}));
vi.mock('../api/operations',async original=>({...await original<typeof import('../api/operations')>(),getOperation:vi.fn(),listOperations:vi.fn(),openOperations:vi.fn()}));
const scope={employee_id:'owner',brand_id:'44fb5b8cf9f4700a8ca57bd06605377e',application_id:'p4-columbia-review',shop_id:'synthetic-shop'};
const task:ReviewTask={...scope,task_id:'a'.repeat(32),standard_sha256:'b'.repeat(64),state:'PREPARED'};
const signal=()=>new AbortController().signal;
beforeEach(()=>{localStorage.clear();vi.stubGlobal('crypto',webcrypto);Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_name:unknown,_options:unknown,fn:(lock:object)=>unknown)=>fn({})}});});
afterEach(()=>{vi.unstubAllGlobals();vi.resetAllMocks();});
it('立即执行先取得同任务真实执行编号，再沿原帮手保存名称与提醒',async()=>{
  const create=vi.fn(async()=>task),flow={taskName:'离线原表核对',plannedTime:null,notification:{enabled:true,kind:'person',recipient_id:'e18796eb-9547-4ac2-a61a-06c742e7743e'} as const};
  await prepareReviewTask(scope,{original:'same hash'},flow,create,signal());
  vi.mocked(reviewRequest).mockImplementation(async(path)=>path.endsWith('/dispatch')?{...task,execution_id:'real-eid',state:'QUEUED'}:task);
  const current=await confirmReviewTask(scope,task,signal());
  expect(current.execution_id).toBe('real-eid');expect(create).toHaveBeenCalledTimes(1);
  expect(reviewRequest).toHaveBeenCalledWith('tasks/'+task.task_id+'/dispatch',expect.anything(),undefined,undefined,'POST');
  expect(saveExecutionName).toHaveBeenCalledWith('owner','real-eid',expect.objectContaining({display_name:flow.taskName}),expect.anything());
  expect(saveTaskNotification).toHaveBeenCalledWith('owner','real-eid',expect.objectContaining({preference:flow.notification}),expect.anything());
  expect(readReviewSubmission(scope)).toBeNull();expect(readReviewSubmission(scope,task.task_id)?.execution_id).toBe('real-eid');
});
it('定时原样传due_at，不能默改立即；读回必须同一排期',async()=>{
  const due='2099-01-01T08:00:00.000Z';await prepareReviewTask(scope,{}, {taskName:'定时核对',plannedTime:due},async()=>task,signal());
  vi.mocked(reviewRequest).mockImplementation(async path=>path.endsWith('/schedule')?{...task,execution_id:'scheduled-eid',schedule_id:'sid',scheduled_for:due,state:'SCHEDULED'}:task);
  await confirmReviewTask(scope,task,signal());
  expect(reviewRequest).toHaveBeenCalledWith('tasks/'+task.task_id+'/schedule',expect.anything(),{due_at:due},undefined,'POST');
  expect(vi.mocked(reviewRequest).mock.calls.some(([path])=>path.endsWith('/dispatch'))).toBe(false);
});
it('准备未知用同key同原表恢复，改变原表或换owner不能继续该提交',async()=>{
  const create=vi.fn().mockRejectedValueOnce(Error('unknown')).mockResolvedValue(task),flow={taskName:'原任务',plannedTime:null};
  await expect(prepareReviewTask(scope,{source:'one'},flow,create,signal())).rejects.toThrow('unknown');
  await expect(prepareReviewTask(scope,{source:'changed'},flow,create,signal())).rejects.toThrow('同一原表');
  await prepareReviewTask(scope,{source:'one'},flow,create,signal());
  expect(create.mock.calls[0][0]).toBe(create.mock.calls[1][0]);
  expect(readReviewSubmission({...scope,employee_id:'another'})).toBeNull();
});
it('执行响应未知后只GET原任务，不重发执行；服务器后来返回原eid时继续元数据',async()=>{
  await prepareReviewTask(scope,{}, {taskName:'原任务',plannedTime:null},async()=>task,signal());
  vi.mocked(reviewRequest).mockImplementation(async path=>{if(path.endsWith('/dispatch'))throw Error('unknown');return task;});
  await expect(confirmReviewTask(scope,task,signal())).rejects.toThrow('unknown');
  await expect(confirmReviewTask(scope,task,signal())).rejects.toThrow('尚未确认');
  expect(vi.mocked(reviewRequest).mock.calls.filter(([path])=>path.endsWith('/dispatch'))).toHaveLength(1);
  vi.mocked(reviewRequest).mockResolvedValue({...task,execution_id:'original-eid'});
  await confirmReviewTask(scope,task,signal());expect(saveExecutionName).toHaveBeenCalledTimes(1);
});
it('名称明确未生效只更新该步骤原操作号，不重建任务或执行',async()=>{
  await prepareReviewTask(scope,{}, {taskName:'原任务',plannedTime:null},async()=>task,signal());
  const original=readReviewSubmission(scope)!;
  vi.mocked(reviewRequest).mockResolvedValue({...task,execution_id:'original-eid'});
  vi.mocked(saveExecutionName).mockRejectedValueOnce(new TaskStepNotApplied('name',original.name.operationId));
  await expect(confirmReviewTask(scope,task,signal())).rejects.toBeInstanceOf(TaskStepNotApplied);
  vi.mocked(getOperation).mockResolvedValue({state:'NOT_APPLIED',operation_type:'execution.display-name.update'} as never);
  await renewReviewSetting(scope,task.task_id,'name',signal());
  expect(readReviewSubmission(scope)?.name.operationId).not.toBe(original.name.operationId);
  await confirmReviewTask(scope,task,signal());expect(vi.mocked(reviewRequest).mock.calls.every(([path])=>!path.endsWith('/dispatch'))).toBe(true);
});
it('服务端错误归属或定时回执缺失不能保存名称及提醒',async()=>{
  await prepareReviewTask(scope,{}, {taskName:'原任务',plannedTime:null},async()=>task,signal());
  vi.mocked(reviewRequest).mockResolvedValue({...task,employee_id:'other',execution_id:'wrong-eid'});
  await expect(confirmReviewTask(scope,task,signal())).rejects.toThrow('当前员工');expect(saveExecutionName).not.toHaveBeenCalled();
});
it('已保存设置不能被新表单名称静默替换',async()=>{
  const create=vi.fn(async()=>task);
  await prepareReviewTask(scope,{}, {taskName:'原任务',plannedTime:null},create,signal());
  await expect(prepareReviewTask(scope,{}, {taskName:'新任务',plannedTime:null},create,signal())).rejects.toThrow('不能改写');
  expect(create).toHaveBeenCalledTimes(1);
});
it('历史任务的设置恢复不得覆盖同店铺另一在途提交',async()=>{
  await prepareReviewTask(scope,{}, {taskName:'旧任务',plannedTime:null},async()=>task,signal());
  vi.mocked(reviewRequest).mockResolvedValue({...task,execution_id:'old-eid'});
  await confirmReviewTask(scope,task,signal());
  const next={...task,task_id:'c'.repeat(32)};
  await prepareReviewTask(scope,{source:'next'}, {taskName:'新任务',plannedTime:null},async()=>next,signal());
  await expect(confirmReviewTask(scope,task,signal())).rejects.toThrow('不能覆盖');
  expect(readReviewSubmission(scope)?.task_id).toBe(next.task_id);
});

it('多人结果通知未知保留原请求，仅凭明确未生效回执更换提醒操作号，沿用原执行和完整名单',async()=>{
  const notification={enabled:true as const,kind:'person' as const,recipient_id:crypto.randomUUID(),
    include_result:true as const,additional_recipient_ids:[crypto.randomUUID(),crypto.randomUUID()]};
  await prepareReviewTask(scope,{}, {taskName:'多人提醒',plannedTime:null,notification},async()=>task,signal());
  const original=readReviewSubmission(scope)!;
  vi.mocked(reviewRequest).mockResolvedValue({...task,execution_id:'original-eid'});
  vi.mocked(saveTaskNotification).mockRejectedValueOnce(Error('unknown'));
  await expect(confirmReviewTask(scope,task,signal())).rejects.toThrow('unknown');
  vi.mocked(getOperation).mockResolvedValueOnce({state:'UNKNOWN',operation_type:'task-notification.create'} as never)
    .mockResolvedValueOnce({state:'NOT_APPLIED',operation_type:'task-notification.create'} as never);
  await expect(renewReviewSetting(scope,task.task_id,'notification',signal())).rejects.toThrow('未生效');
  expect(readReviewSubmission(scope)?.notification).toEqual(original.notification);
  await renewReviewSetting(scope,task.task_id,'notification',signal());
  const next=readReviewSubmission(scope)!;
  expect(next.name).toEqual(original.name);
  expect(next.notification?.operationId).not.toBe(original.notification!.operationId);
  expect(next.notification?.idempotencyKey).not.toBe(original.notification!.idempotencyKey);
  expect(next.notification?.preference).toEqual(notification);
  await confirmReviewTask(scope,task,signal());
  expect(saveTaskNotification).toHaveBeenLastCalledWith('owner','original-eid',next.notification,expect.anything());
  expect(vi.mocked(reviewRequest).mock.calls.every(([path])=>path==='tasks/'+task.task_id)).toBe(true);
  expect(readReviewSubmission(scope,task.task_id)?.notification?.preference).toEqual(notification);
});
it('拒绝损坏的接收人草稿，不能派发执行或登记通知',async()=>{
  const notification={enabled:true as const,kind:'person' as const,recipient_id:crypto.randomUUID(),include_result:true as const};
  await prepareReviewTask(scope,{}, {taskName:'草稿核对',plannedTime:null,notification},async()=>task,signal());
  const original=readReviewSubmission(scope)!;
  original.notification!.preference.additional_recipient_ids=[notification.recipient_id];
  localStorage.setItem(localStorage.key(0)!,JSON.stringify(original));
  await expect(confirmReviewTask(scope,task,signal())).rejects.toThrow('无法核对原任务提交记录');
  expect(reviewRequest).not.toHaveBeenCalled();
  expect(saveTaskNotification).not.toHaveBeenCalled();
});

it.each([
  ['create',1,'notify',true],['retry',3,'notify',true],['cancel',5,'notify',true],
  ['retry',6,'notify',false],['retry',0,'notify',false],['retry',3,'other',false],['delivery',3,'notify',false],
] as const)('核对原通知设置及发送后递增的版本 %s %s %s',async(type,revision,id,ready)=>{
  const execution_id='original-eid',ref={...scope,module_id:'P4',execution_id};
  vi.mocked(coreRequest).mockResolvedValue({execution_id,display_name:'原任务',revision:1});
  vi.mocked(readTaskNotification).mockResolvedValue({execution_id,notification_id:'notify',revision:5} as never);
  const ack={state:'COMMITTED',acknowledgement_state:'ACKNOWLEDGED'};
  vi.mocked(listOperations).mockResolvedValue({next_cursor:null,items:[
    {...ack,operation_type:'execution.display-name.update',result_ref:{...ref,type:'execution-display-name',id:execution_id,revision:1}},
    {...ack,operation_type:'task-notification.'+type,result_ref:{...ref,type:'task-notification',id,revision}},
  ]} as never);
  vi.mocked(openOperations).mockResolvedValueOnce([]).mockResolvedValueOnce([{state:'UNKNOWN'}] as never);
  expect(await reviewSettingsConfirmed(scope,{...task,execution_id},signal())).toBe(ready);
  if(ready)expect(await reviewSettingsConfirmed(scope,{...task,execution_id},signal())).toBe(false);
});

it('名称已保存且任务快速结束，原草稿的通知尚未登记时保留恢复入口',async()=>{
  const notification={enabled:true as const,kind:'person' as const,recipient_id:crypto.randomUUID(),include_result:true as const};
  await prepareReviewTask(scope,{}, {taskName:'离线任务',plannedTime:null,notification},async()=>task,signal());
  const execution_id='quick-task',current={...task,execution_id,state:'COMPLETED'};
  vi.mocked(coreRequest).mockResolvedValue({execution_id,display_name:'离线任务',revision:1});
  vi.mocked(readTaskNotification).mockRejectedValue(new ApiError(404,'RESOURCE_NOT_FOUND'));
  expect(await reviewSettingsConfirmed(scope,current,signal())).toBe(false);
  vi.mocked(reviewRequest).mockResolvedValue(current);
  await confirmReviewTask(scope,current,signal());
  expect(saveTaskNotification).toHaveBeenCalledTimes(1);
  expect(reviewRequest).toHaveBeenCalledTimes(1);
});

const bapeScope={...scope,brand_id:'b3fcfcc319ba669fae2a92780cc62601',application_id:'p4-bape-price-verification'};
const retryFlow={taskName:'原表核对',plannedTime:null};

it('另一标签页完成同店原单后刷新并继续，不会创建新单或覆盖下一单',async()=>{
  const saved=await prepareReviewTask(bapeScope,{},retryFlow,async()=>({...task,...bapeScope}),signal());
  const intent=JSON.parse(JSON.stringify({key:readReviewSubmission(bapeScope)!.key,task:saved.task_id}));
  vi.mocked(reviewRequest).mockResolvedValue({...saved,state:'QUEUED',execution_id:'saved-id'});
  await confirmReviewTask(bapeScope,saved,signal());
  expect(readReviewSubmission(bapeScope)).toBeNull();
  const post=vi.fn(async()=>saved);
  await expect(prepareReviewTask(bapeScope,{},retryFlow,post,signal(),false,intent)).rejects.toThrow('没有匹配');
  await prepareReviewTask(bapeScope,{},retryFlow,async()=>({...saved,task_id:'next'}),signal());
  await expect(prepareReviewTask(bapeScope,{},retryFlow,post,signal(),false,intent)).rejects.toThrow('没有匹配');
  expect(readReviewSubmission(bapeScope)?.task_id).toBe('next');
  expect(post).not.toHaveBeenCalled();
});

it.each([scope,{...scope,brand_id:'842552234f8c9496f6c55ba2359ae221',application_id:'p4-rapido-review'}])('其他品牌遇到映射错误也保留原记录 $application_id',async other=>{
  await expect(prepareReviewTask(other,{},retryFlow,async()=>{throw new BapeMappingRejected();},signal())).rejects.toThrow('尚未确认');
  expect(readReviewSubmission(other)?.key).toBeTruthy();
});

it('同一店铺的记录已变更时不清除',async()=>{
  await expect(prepareReviewTask(bapeScope,{},retryFlow,async()=>{
    const key=Object.keys(localStorage).find(k=>k.startsWith('ops-three-brand-review:'))!;
    localStorage.setItem(key,JSON.stringify({...readReviewSubmission(bapeScope),task_id:'other'}));
    throw new BapeMappingRejected();
  },signal())).rejects.toThrow('尚未确认');
  expect(readReviewSubmission(bapeScope)?.task_id).toBe('other');
});

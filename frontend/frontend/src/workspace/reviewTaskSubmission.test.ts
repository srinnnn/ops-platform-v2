import {webcrypto} from 'node:crypto';
import {correctNotice,ReviewNoticeCorrection,BapeMappingNotCreated} from './reviewTaskSubmission';
import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {prepareReviewTask,confirmReviewTask,readReviewSubmission,reviewSettingsConfirmed,renewReviewSetting,type ReviewTask} from './reviewTaskSubmission';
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
  const create=vi.fn(async()=>task),flow={taskName:'离线原表核对',plannedTime:null,notification:{enabled:true,kind:'person',include_result:true,recipient_id:'e18796eb-9547-4ac2-a61a-06c742e7743e'} as const};
  vi.mocked(coreRequest).mockResolvedValue({state:'AVAILABLE',items:[{recipient_id:flow.notification.recipient_id}],has_more:false});
  vi.mocked(saveTaskNotification).mockResolvedValue({enabled:true} as never);
  await prepareReviewTask(scope,{original:'same hash'},flow,create,signal());
  vi.mocked(reviewRequest).mockImplementation(async(path)=>path.endsWith('/dispatch')?{...task,execution_id:'real-eid',state:'QUEUED'}:task);
  const current=await confirmReviewTask(scope,task,signal());
  expect(current.execution_id).toBe('real-eid');expect(create).toHaveBeenCalledTimes(1);
  expect(reviewRequest).toHaveBeenCalledWith('tasks/'+task.task_id+'/dispatch',expect.anything(),undefined,undefined,'POST');
  expect(saveExecutionName).toHaveBeenCalledWith('owner','real-eid',expect.objectContaining({display_name:flow.taskName}),expect.anything());
  expect(saveTaskNotification).toHaveBeenCalledWith('owner','real-eid',expect.objectContaining({preference:flow.notification}),expect.anything(),expect.any(Function));
  expect(readReviewSubmission(scope)).toBeNull();expect(readReviewSubmission(scope,task.task_id)?.execution_id).toBe('real-eid');
});
it.each([true,false])('附加收件人随原任务提交，主收件人必须与本人一致 self=%s',async matching=>{
  const owner=crypto.randomUUID(),extra=crypto.randomUUID();
  const notification={enabled:true,kind:'person',include_result:true,recipient_id:owner,additional_recipient_ids:[extra]} as const;
  const pref={...notification,additional_recipient_ids:[extra]};
  vi.mocked(coreRequest).mockResolvedValue({state:'AVAILABLE',items:[{recipient_id:matching?owner:extra}],has_more:false});
  vi.mocked(saveTaskNotification).mockResolvedValue({enabled:true} as never);
  await prepareReviewTask(scope,{}, {taskName:'附加通知',plannedTime:null,notification:pref},async()=>task,signal());
  vi.mocked(reviewRequest).mockResolvedValue({...task,execution_id:'real-eid',state:'QUEUED'});
  const result=confirmReviewTask(scope,task,signal());
  if(!matching){
    await expect(result).rejects.toThrow('本人飞书绑定未能核实');
    expect(saveTaskNotification).not.toHaveBeenCalled();
    return;
  }
  await result;
  expect(saveTaskNotification).toHaveBeenCalledTimes(1);
  expect(saveTaskNotification).toHaveBeenCalledWith('owner','real-eid',expect.objectContaining({preference:pref}),expect.anything(),expect.any(Function));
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

it('三品牌登记未知只核原执行，改选或离线不登记，恢复后沿用原键和电脑',async()=>{
  const laptop={employee_id:scope.employee_id,device_name:'原电脑',resource_id:'e'.repeat(32),binding_id:'d'.repeat(32),
    resource_generation:2,expires_at:'2099-01-01T00:00:00Z',pilot_auto:true,revoked:false,redeemed:true} as const;
  let selected=laptop.binding_id,online=true;
  const confirmed:{current?:import('./ReviewComputerChoice').ComputerIntent}={};
  const selection={intent:{computer:laptop,operation:'web',stillSelected:()=>selected===laptop.binding_id},confirmed};
  const prepared={...task,operation:'web'};
  const create=vi.fn(async()=>prepared);
  const flow={taskName:'原任务',plannedTime:null};
  await prepareReviewTask(scope,{},flow,create,signal(),selection);
  const key=readReviewSubmission(scope)!.key;
  const submitted={...prepared,execution_id:'the-execution',state:'QUEUED'};
  vi.mocked(reviewRequest).mockResolvedValueOnce(prepared).mockResolvedValue(submitted);
  const attempts:unknown[]=[];
  vi.mocked(coreRequest).mockImplementation(async(path,opts)=>{
    if(path==='/me/device-bindings')return {items:online?[laptop]:[]};
    if(path!=='/automation/my-review-starts')throw Error('unexpected request');
    attempts.push(opts?.body);
    if(attempts.length===1)throw Error('unknown');
    return opts?.body;
  });
  const confirm=()=>confirmReviewTask(scope,prepared,signal(),confirmed.current);
  await expect(confirm()).rejects.toThrow('登记待确认');
  selected='b'.repeat(32);
  await expect(prepareReviewTask(scope,{},flow,create,signal(),selection)).rejects.toThrow('执行电脑已变化');
  await expect(confirm()).rejects.toThrow('执行电脑已变化');
  selected=laptop.binding_id;online=false;
  await expect(confirm()).rejects.toThrow('原电脑已离线');
  expect(attempts).toHaveLength(1);expect(readReviewSubmission(scope)?.key).toBe(key);
  online=true;await confirm();
  expect(attempts).toHaveLength(2);expect(attempts[0]).toEqual(attempts[1]);
  expect(create).toHaveBeenCalledTimes(1);
  expect(vi.mocked(reviewRequest).mock.calls.filter(([path])=>path.endsWith('/dispatch'))).toHaveLength(1);
});

const pref={enabled:true,kind:'person',include_result:true,recipient_id:'e18796eb-9547-4ac2-a61a-06c742e7743e'} as const;
it('创建上传耗时导致提醒过期，不先排期，改正后仅原任务一次排期',async()=>{
  const due='2099-01-03T00:00:00.000Z',notice={...pref,remind_at:'2099-01-01T01:00:00.000Z'};
  await prepareReviewTask(scope,{}, {taskName:'定时原件',plannedTime:due,notification:notice},async()=>task,signal());
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse('2099-01-01T02:00:00Z'));
  try{
    vi.mocked(reviewRequest).mockResolvedValue(task);
    await expect(confirmReviewTask(scope,task,signal())).rejects.toBeInstanceOf(ReviewNoticeCorrection);
    expect(reviewRequest).toHaveBeenCalledTimes(1);
    const old=readReviewSubmission(scope)!;
    await correctNotice(scope,task.task_id,old.notification!.operationId,{...notice,remind_at:'2099-01-02T01:00:00Z'},signal());
    vi.mocked(reviewRequest).mockResolvedValueOnce(task).mockResolvedValue({...task,execution_id:'eid',scheduled_for:due,schedule_id:'sid'});
    vi.mocked(coreRequest).mockResolvedValue({state:'AVAILABLE',items:[pref],has_more:false});
    vi.mocked(saveTaskNotification).mockResolvedValue({enabled:true} as never);
    await confirmReviewTask(scope,task,signal());
    expect(vi.mocked(reviewRequest).mock.calls.filter(([url])=>url.endsWith('/schedule'))).toHaveLength(1);
    expect(readReviewSubmission(scope,task.task_id)?.key).toBe(old.key);
  }finally{clock.mockRestore();}
});
it.each([403,404])('接收人失权 %i 只更正已证实未写入的原通知，不作为应用失权',async status=>{
  await prepareReviewTask(scope,{}, {taskName:'原任务',plannedTime:null,notification:pref},async()=>task,signal());
  const queued={...task,execution_id:'same-eid',state:'QUEUED'};
  vi.mocked(reviewRequest).mockResolvedValueOnce(task).mockResolvedValue(queued);
  vi.mocked(coreRequest).mockResolvedValue({state:'AVAILABLE',items:[pref],has_more:false});
  vi.mocked(saveTaskNotification).mockImplementationOnce(async(_a,_e,_r,_s,write)=>{write!();throw new ApiError(status,'PERMISSION_DENIED');});
  vi.mocked(getOperation).mockResolvedValue({state:'NOT_APPLIED',operation_type:'task-notification.create'} as never);
  await expect(confirmReviewTask(scope,task,signal())).rejects.toBeInstanceOf(ReviewNoticeCorrection);
  expect(await reviewSettingsConfirmed(scope,queued,signal())).toBe(false);
  const original=readReviewSubmission(scope)!.notification!.operationId;
  for(const state of ['COMMITTED','UNKNOWN','PENDING']){
    vi.mocked(getOperation).mockResolvedValueOnce({state,operation_type:'task-notification.create'} as never);
    await expect(correctNotice(scope,task.task_id,original,null,signal())).rejects.toThrow('不能修改');
    expect(readReviewSubmission(scope)!.notification!.operationId).toBe(original);
  }
  await correctNotice(scope,task.task_id,original,null,signal());
  await confirmReviewTask(scope,task,signal());
  expect(vi.mocked(reviewRequest).mock.calls.filter(([url])=>url.endsWith('/dispatch'))).toHaveLength(1);
  expect(saveTaskNotification).toHaveBeenCalledTimes(1);
  expect(readReviewSubmission(scope)).toBeNull();
});
it('重开待办不能从本地历史授权电脑，必须明确手动继续',async()=>{
  const original={...task,operation:'web'},queued={...original,state:'QUEUED',execution_id:'same'};
  await prepareReviewTask(scope,{}, {taskName:'核对原件',plannedTime:null},async()=>original,signal(),
    {confirmed:{},intent:{computer:{} as never,operation:'web',stillSelected:()=>true}});
  vi.mocked(reviewRequest).mockResolvedValue(queued);
  await expect(confirmReviewTask(scope,queued,signal())).rejects.toThrow('手动继续');
  const key=readReviewSubmission(scope)!.key;
  await confirmReviewTask(scope,queued,signal(),undefined,key);
  expect(readReviewSubmission(scope)).toBeNull();
  expect(coreRequest).not.toHaveBeenCalled();
  expect(vi.mocked(reviewRequest).mock.calls.every(([path])=>path.endsWith(task.task_id))).toBe(true);
});
it('通知已尝试后本人解绑，先读回执，未知不重发，明确未生效才允许放弃',async()=>{
  await prepareReviewTask(scope,{}, {taskName:'保留原件',plannedTime:null,notification:pref},async()=>task,signal());
  const queued={...task,execution_id:'same',state:'QUEUED'};
  vi.mocked(reviewRequest).mockResolvedValue(queued);
  vi.mocked(coreRequest).mockResolvedValueOnce({state:'AVAILABLE',items:[pref],has_more:false})
    .mockResolvedValue({state:'NOT_CONNECTED',items:[],has_more:false});
  vi.mocked(saveTaskNotification).mockImplementationOnce(async(_a,_e,_r,_s,write)=>{write!();throw Error('连接中断');});
  await expect(confirmReviewTask(scope,queued,signal())).rejects.toThrow('连接中断');
  const operation=readReviewSubmission(scope)!.notification!.operationId;
  vi.mocked(getOperation).mockResolvedValueOnce({state:'UNKNOWN',operation_type:'task-notification.create'} as never)
    .mockResolvedValue({state:'NOT_APPLIED',operation_type:'task-notification.create'} as never);
  await expect(confirmReviewTask(scope,queued,signal())).rejects.toThrow('待确认');
  await expect(confirmReviewTask(scope,queued,signal())).rejects.toBeInstanceOf(ReviewNoticeCorrection);
  expect(vi.mocked(getOperation).mock.calls[0][1]).toBe(operation);
  expect(coreRequest).toHaveBeenCalledTimes(1);
  await correctNotice(scope,task.task_id,operation,null,signal());
  await confirmReviewTask(scope,queued,signal());
  expect(saveTaskNotification).toHaveBeenCalledTimes(1);
  expect(readReviewSubmission(scope)).toBeNull();
});

it('多人结果通知未知保留原请求，仅凭明确未生效回执更换提醒操作号，沿用原执行和完整名单',async()=>{
  const notification={enabled:true as const,kind:'person' as const,recipient_id:crypto.randomUUID(),
    include_result:true as const,additional_recipient_ids:[crypto.randomUUID(),crypto.randomUUID()]};
  await prepareReviewTask(scope,{}, {taskName:'多人提醒',plannedTime:null,notification},async()=>task,signal());
  const original=readReviewSubmission(scope)!;
  vi.mocked(reviewRequest).mockResolvedValue({...task,execution_id:'original-eid'});
  vi.mocked(coreRequest).mockResolvedValue({state:'AVAILABLE',items:[{recipient_id:notification.recipient_id}],has_more:false});
  vi.mocked(saveTaskNotification).mockImplementationOnce(async(_employee,_execution,_request,_signal,before)=>{before?.();throw Error('unknown');}).mockResolvedValue({enabled:true} as never);
  await expect(confirmReviewTask(scope,task,signal())).rejects.toThrow('unknown');
  vi.mocked(getOperation).mockResolvedValueOnce({state:'UNKNOWN',operation_type:'task-notification.create'} as never)
    .mockResolvedValueOnce({state:'NOT_APPLIED',operation_type:'task-notification.create'} as never);
  await expect(renewReviewSetting(scope,task.task_id,'notification',signal())).rejects.toThrow('未生效');
  expect(readReviewSubmission(scope)?.notification).toEqual(original.notification);
  await correctNotice(scope,task.task_id,original.notification!.operationId,notification,signal());
  const next=readReviewSubmission(scope)!;
  expect(next.name).toEqual(original.name);
  expect(next.notification?.operationId).not.toBe(original.notification!.operationId);
  expect(next.notification?.idempotencyKey).not.toBe(original.notification!.idempotencyKey);
  expect(next.notification?.preference).toEqual(notification);
  await confirmReviewTask(scope,task,signal());
  expect(saveTaskNotification).toHaveBeenLastCalledWith('owner','original-eid',next.notification,expect.anything(),expect.any(Function));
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
  vi.mocked(readTaskNotification).mockResolvedValue({execution_id,notification_id:'notify',revision:5,enabled:type!=='cancel',status:type==='cancel'?'SUPPRESSED':'ACCEPTED'} as never);
  const ack={state:'COMMITTED',acknowledgement_state:'ACKNOWLEDGED',acknowledgement_mode:'OBJECT_VERIFIED'};
  vi.mocked(listOperations).mockResolvedValue({next_cursor:null,items:[
    {...ack,operation_type:'execution.display-name.update',result_ref:{...ref,type:'execution-display-name',id:execution_id,revision:1}},
    ...(type==='retry'&&revision===3&&id==='notify'?[{...ack,operation_type:'task-notification.create',result_ref:{...ref,type:'task-notification',id,revision:1}}]:[]),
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
  vi.mocked(coreRequest).mockResolvedValue({state:'AVAILABLE',items:[{recipient_id:notification.recipient_id}],has_more:false});
  vi.mocked(saveTaskNotification).mockResolvedValue({enabled:true} as never);
  vi.mocked(reviewRequest).mockResolvedValue(current);
  await confirmReviewTask(scope,current,signal());
  expect(saveTaskNotification).toHaveBeenCalledTimes(1);
  expect(reviewRequest).toHaveBeenCalledTimes(1);
});

it('三品牌定时执行只保存结果名单，提前提醒由服务端负责',async()=>{
  const due='2099-01-01T08:00:00.000Z';
  const notification={enabled:true as const,kind:'person' as const,recipient_id:crypto.randomUUID(),
    include_result:true as const,additional_recipient_ids:[crypto.randomUUID()]};
  vi.mocked(coreRequest).mockResolvedValue({state:'AVAILABLE',items:[{recipient_id:notification.recipient_id}],has_more:false});
  vi.mocked(saveTaskNotification).mockImplementationOnce(async(_employee,_execution,_request,_signal,before)=>{
    before?.();return {enabled:true} as never;
  });
  await prepareReviewTask(scope,{}, {taskName:'定时复查',plannedTime:due,notification},async()=>task,signal());
  vi.mocked(reviewRequest).mockImplementation(async path=>path.endsWith('/schedule')?{...task,execution_id:'eid',schedule_id:'sid',scheduled_for:due,state:'SCHEDULED'}:task);
  await confirmReviewTask(scope,task,signal());
  expect(vi.mocked(saveTaskNotification).mock.calls[0][2].preference).toStrictEqual(notification);
});

it('跨标签恢复店铺 22 丢失的建单回执，只能复用相同浏览器、原表、映射和设置的原键',async()=>{
  const shop={...scope,brand_id:'b3fcfcc319ba669fae2a92780cc62601',application_id:'p4-bape-price-verification',shop_id:'22'};
  const flow={taskName:'浏览器核价',plannedTime:null,bapeBrowser:'a'.repeat(32)+':'+'b'.repeat(32)+':1'};
  const input={sha256:task.standard_sha256,mapping:'{"price_column":2}'};
  const saved={...task,...shop,export_confirmed:true};
  const create=vi.fn().mockRejectedValueOnce(Error('响应中断')).mockResolvedValue(saved);
  await expect(prepareReviewTask(shop,input,flow,create,signal())).rejects.toThrow('响应中断');
  const key=readReviewSubmission(shop)!.key;
  expect(readReviewSubmission({...shop,employee_id:'other'})).toBeNull();
  await expect(prepareReviewTask(shop,input,{...flow,bapeBrowser:flow.bapeBrowser.slice(0,-1)+'2'},create,signal())).rejects.toThrow('原提交');
  await expect(prepareReviewTask(shop,input,{...flow,taskName:'另一次核对'},create,signal())).rejects.toThrow('设置');
  await expect(prepareReviewTask(shop,{...input,sha256:'c'.repeat(64)},flow,create,signal())).rejects.toThrow('同一原表');
  await expect(prepareReviewTask(shop,{...input,mapping:'{}'},flow,create,signal())).rejects.toThrow('同一原表');
  expect(reviewRequest).not.toHaveBeenCalled();
  vi.mocked(reviewRequest).mockResolvedValueOnce({...shop,idempotency_key:key,state:'NOT_FOUND',task_id:null});
  await expect(prepareReviewTask(shop,input,flow,create,signal())).resolves.toEqual(saved);
  expect(readReviewSubmission(shop)?.task_id).toBe(saved.task_id);
  await expect(prepareReviewTask(shop,input,flow,create,signal())).rejects.toThrow('原提交');
  expect(create.mock.calls).toEqual([[key],[key]]);
  expect(reviewRequest).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('idempotency_key='+key),expect.anything());
});

it('先前建单结果未知，后续拒绝选列也不能释放原提交',async()=>{
  const shop={...scope,brand_id:'b3fcfcc319ba669fae2a92780cc62601',application_id:'p4-bape-price-verification',shop_id:'22'};
  const flow={taskName:'浏览器核价',plannedTime:null,bapeBrowser:'a'.repeat(32)+':'+'b'.repeat(32)+':1'};
  const input={sha256:task.standard_sha256,mapping:'{"price_column":2}'};
  await expect(prepareReviewTask(shop,input,flow,async()=>{throw Error('lost');},signal())).rejects.toThrow('lost');
  const saved=readReviewSubmission(shop);
  expect(saved?.key).toBeTruthy();
  vi.mocked(reviewRequest).mockResolvedValueOnce({...shop,idempotency_key:saved!.key,state:'NOT_FOUND',task_id:null});
  await expect(prepareReviewTask(shop,input,flow,async()=>{throw new BapeMappingNotCreated();},signal())).rejects.toThrow('原提交结果仍待核对');
  expect(readReviewSubmission(shop)).toEqual(saved);
});

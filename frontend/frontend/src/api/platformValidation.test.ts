import {afterEach,expect,it,vi} from 'vitest';
import {ApiError,coreRequest} from './core';
import {confirmOperation,getOperation} from './operations';
import {ValidationLookupInterrupted,createValidationTask,confirmValidationTask,readValidationTask,type ValidationCreateRequest} from './platformValidation';
vi.mock('./core',async load=>({...await load<typeof import('./core')>(),coreRequest:vi.fn()}));
vi.mock('./operations',()=>({getOperation:vi.fn(),confirmOperation:vi.fn(),operationReceiptsChanged:'receipt-change'}));
afterEach(()=>vi.resetAllMocks());
const request:ValidationCreateRequest={operationId:'80000000-0000-4000-8000-000000000001',idempotencyKey:'80000000-0000-4000-8000-000000000002',body:{task_id:'task-1',display_name:'验收任务',require_confirmation:false}};
const view={execution_id:'exec-1',task_id:'task-1',employee_id:'owner',brand_id:'brand-1',application_id:'platform-validation',source_application:'ops-platform-validation',dispatch_state:'QUEUED',revision:1,synthetic_acceptance:true,result_ref:null,closure_state:'',event_revision:0,lease_id:null,fencing_token:0,lease_expires_at:null};
const receipt={operation_id:request.operationId,operation_type:'platform-validation.task.create',state:'COMMITTED',acknowledgement_state:'UNACKNOWLEDGED',
  result_ref:{type:'platform-validation-task',id:'exec-1',employee_id:'owner',brand_id:'brand-1',module_id:'P1',application_id:'platform-validation',revision:1}};
const signal=()=>new AbortController().signal;
const missing=()=>new ApiError(404,'RESOURCE_NOT_FOUND');

it('resolves accepted execution from its committed receipt, then reads and acknowledges that exact object',async()=>{
 vi.mocked(getOperation).mockRejectedValueOnce(missing()).mockResolvedValueOnce(receipt as never);
 vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(202,'HTTP_202','','UNKNOWN')).mockResolvedValueOnce(view);
 await expect(createValidationTask('owner','brand-1',request,true,signal())).resolves.toEqual(view);
 expect(vi.mocked(coreRequest).mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1);
 expect(coreRequest).toHaveBeenNthCalledWith(1,'/me/platform-validation/tasks',expect.objectContaining({body:request.body,operationId:request.operationId,idempotencyKey:request.idempotencyKey}));
 expect(confirmOperation).toHaveBeenCalledWith('owner',request.operationId,'OBJECT_VERIFIED',expect.any(AbortSignal));
});
it('recovers after transport uncertainty without ever issuing a second POST',async()=>{
 vi.mocked(getOperation).mockRejectedValueOnce(missing()).mockRejectedValueOnce(missing());
 vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'));
 await expect(createValidationTask('owner','brand-1',request,true,signal())).rejects.toMatchObject({outcome:'UNKNOWN'});
 vi.mocked(getOperation).mockResolvedValue(receipt as never);vi.mocked(coreRequest).mockResolvedValue(view);
 await expect(createValidationTask('owner','brand-1',request,false,signal())).resolves.toEqual(view);
 expect(vi.mocked(coreRequest).mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1);
});
it.each(['PENDING','UNKNOWN','NOT_APPLIED','missing'])('does not write when recovering %s',async state=>{
 if(state==='missing')vi.mocked(getOperation).mockRejectedValue(missing());else vi.mocked(getOperation).mockResolvedValue({...receipt,state} as never);
 await expect(createValidationTask('owner','brand-1',request,false,signal())).rejects.toThrow();
 expect(coreRequest).not.toHaveBeenCalled();expect(confirmOperation).not.toHaveBeenCalled();
});
it.each([{employee_id:'other'},{brand_id:'other'},{application_id:'legacy'},{source_application:'ops-p1-data'},{synthetic_acceptance:false},{task_id:'other'},{revision:0}])('rejects mismatched task metadata before ACK',async delta=>{
 vi.mocked(getOperation).mockResolvedValue(receipt as never);vi.mocked(coreRequest).mockResolvedValue({...view,...delta});
 await expect(createValidationTask('owner','brand-1',request,false,signal())).rejects.toThrow();expect(confirmOperation).not.toHaveBeenCalled();
});
it.each([{employee_id:'other'},{brand_id:'other'},{application_id:'legacy'},{module_id:'P4'},{id:'other'},{revision:0}])('rejects mismatched receipt binding before confirmation',async delta=>{
 vi.mocked(getOperation).mockResolvedValue({...receipt,result_ref:{...receipt.result_ref,...delta}} as never);
 vi.mocked(coreRequest).mockResolvedValue(view);
 await expect(createValidationTask('owner','brand-1',request,false,signal())).rejects.toThrow();expect(confirmOperation).not.toHaveBeenCalled();
});
it('retains the original immutable request if ACK fails and resumes by readback',async()=>{
 const before=JSON.stringify(request);vi.mocked(getOperation).mockResolvedValue(receipt as never);vi.mocked(coreRequest).mockResolvedValue(view);
 vi.mocked(confirmOperation).mockRejectedValueOnce(new Error('ACK unavailable'));
 await expect(createValidationTask('owner','brand-1',request,false,signal())).rejects.toThrow('ACK unavailable');
 expect(JSON.stringify(request)).toBe(before);
 vi.mocked(confirmOperation).mockResolvedValueOnce(receipt as never);
 await createValidationTask('owner','brand-1',request,false,signal());
 expect(vi.mocked(coreRequest).mock.calls.some(([,o])=>o?.method==='POST')).toBe(false);
});
it('confirms the original execution without accepting a lower persisted revision',async()=>{
 const r={operationId:request.operationId,idempotencyKey:request.idempotencyKey,body:{expected_revision:3}};
 vi.mocked(getOperation).mockResolvedValue({...receipt,operation_type:'platform-validation.task.confirm',result_ref:{...receipt.result_ref,revision:4}} as never);
 vi.mocked(coreRequest).mockResolvedValue({...view,revision:5,dispatch_state:'RUNNING'});
 await expect(confirmValidationTask('owner','brand-1','exec-1',r,false,signal())).resolves.toMatchObject({revision:5});
 vi.mocked(coreRequest).mockResolvedValue({...view,revision:3});
 await expect(confirmValidationTask('owner','brand-1','exec-1',r,false,signal())).rejects.toThrow();
});
it('accepts legitimate owner confirmation at the same execution revision before the worker advances',async()=>{
 const r={operationId:request.operationId,idempotencyKey:request.idempotencyKey,body:{expected_revision:3}};
 vi.mocked(getOperation).mockResolvedValue({...receipt,operation_type:'platform-validation.task.confirm',result_ref:{...receipt.result_ref,revision:3}} as never);
 vi.mocked(coreRequest).mockResolvedValue({...view,revision:3,dispatch_state:'WAITING_FOR_USER'});
 await expect(confirmValidationTask('owner','brand-1','exec-1',r,false,signal())).resolves.toMatchObject({revision:3});
 expect(confirmOperation).toHaveBeenCalled();
});
const notification={notification_id:'a'.repeat(32),execution_id:'exec-1',recipient_id:'80000000-0000-4000-8000-000000000003',trigger:'REMINDER',event_revision:0,revision:1,immediate:true,enabled:true,status:'PENDING',remind_at:'2026-12-06T03:00:00Z'};
it('verifies atomically registered notification before the task creation ACK',async()=>{
 const atomic={...request,body:{...request.body,notification:{recipient_id:notification.recipient_id}}};
 vi.mocked(getOperation).mockResolvedValue(receipt as never);vi.mocked(coreRequest).mockResolvedValue({...view,notification});
 await expect(createValidationTask('owner','brand-1',atomic,false,signal())).resolves.toMatchObject({notification});
 expect(vi.mocked(coreRequest).mock.calls.some(([,o])=>o?.method==='POST')).toBe(false);expect(confirmOperation).toHaveBeenCalled();
});
it.each([null,{...notification,recipient_id:'80000000-0000-4000-8000-000000000009'},{...notification,execution_id:'other'},{...notification,immediate:false},{...notification,notification_id:'invalid'}])('does not ACK missing or mismatched atomic notification',async actual=>{
 const atomic={...request,body:{...request.body,notification:{recipient_id:notification.recipient_id}}};
 vi.mocked(getOperation).mockResolvedValue(receipt as never);vi.mocked(coreRequest).mockResolvedValue({...view,notification:actual});
 await expect(createValidationTask('owner','brand-1',atomic,false,signal())).rejects.toThrow();expect(confirmOperation).not.toHaveBeenCalled();
});
it('compares the original scheduled reminder instant including timezone offsets',async()=>{
 const atomic={...request,body:{...request.body,notification:{recipient_id:notification.recipient_id,remind_at:'2099-01-01T12:00:00+08:00'}}};
 vi.mocked(getOperation).mockResolvedValue(receipt as never);vi.mocked(coreRequest).mockResolvedValue({...view,notification:{...notification,immediate:false,remind_at:'2099-01-01T04:00:00Z'}});
 await expect(createValidationTask('owner','brand-1',atomic,false,signal())).resolves.toBeTruthy();
});
it('rejects unknown request fields and invalid object paths without a request',async()=>{
 await expect(createValidationTask('owner','brand-1',{...request,body:{...request.body,brand_id:'other'}} as never,true,signal())).rejects.toThrow();
 await expect(readValidationTask('owner','brand-1','../escape',signal())).rejects.toThrow();
 expect(coreRequest).not.toHaveBeenCalled();expect(getOperation).not.toHaveBeenCalled();
});

it.each([true,false])('仅首次写入前查询被中止时可以证明未提交，首次=%s',async first=>{
 const controller=new AbortController();
 vi.mocked(getOperation).mockImplementationOnce(async()=>{controller.abort();throw controller.signal.reason;});
 const result=createValidationTask('owner','brand-1',request,first,controller.signal);
 if(first)await expect(result).rejects.toBeInstanceOf(ValidationLookupInterrupted);
 else await expect(result).rejects.not.toBeInstanceOf(ValidationLookupInterrupted);
 expect(coreRequest).not.toHaveBeenCalled();
});
it('写入开始后中止仍是待核对结果，不能当成未发送',async()=>{
 const controller=new AbortController();
 vi.mocked(getOperation).mockRejectedValueOnce(missing());
 vi.mocked(coreRequest).mockImplementationOnce(async()=>{controller.abort();throw controller.signal.reason;});
 await expect(createValidationTask('owner','brand-1',request,true,controller.signal)).rejects.not.toBeInstanceOf(ValidationLookupInterrupted);
 expect(coreRequest).toHaveBeenCalledTimes(1);
});

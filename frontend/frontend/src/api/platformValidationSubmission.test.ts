import {afterEach,expect,it,vi} from 'vitest';
import {ApiError} from './core';
import {ValidationLookupInterrupted,createValidationTask} from './platformValidation';
import {confirmOperation,getOperation} from './operations';
import {saveTaskNotification} from './taskNotifications';
import {getPendingValidation,startValidationSubmission,resumeValidationSubmission} from './platformValidationSubmission';
vi.mock('./platformValidation',async load=>({...await load<typeof import('./platformValidation')>(),createValidationTask:vi.fn()}));
vi.mock('./operations',async load=>({...await load<typeof import('./operations')>(),getOperation:vi.fn(),confirmOperation:vi.fn()}));
vi.mock('./taskNotifications',async load=>({...await load<typeof import('./taskNotifications')>(),saveTaskNotification:vi.fn()}));
afterEach(()=>{localStorage.clear();vi.restoreAllMocks();vi.resetAllMocks();});
const body={display_name:'独立验收',require_confirmation:false};
const preference={enabled:true as const,kind:'person' as const,recipient_id:'80000000-0000-4000-8000-000000000003'};
const task={execution_id:'exec-1'};
const signal=()=>new AbortController().signal;
const rejected=(id:string)=>({operation_id:id,operation_type:'platform-validation.task.create',state:'NOT_APPLIED',acknowledgement_state:'UNACKNOWLEDGED',available_acknowledgement_mode:'OUTCOME_ACKNOWLEDGED'});
const acknowledged=(id:string)=>({...rejected(id),acknowledgement_state:'ACKNOWLEDGED',acknowledgement_mode:'OUTCOME_ACKNOWLEDGED',available_acknowledgement_mode:null,acknowledged_by:'owner',acknowledged_at:'2026-12-06T00:00:00Z'});
it('persists atomic notification input and attempted flag before one task submission',async()=>{
 const request=startValidationSubmission('owner','brand-1',body,preference);
 expect(request.task.body.notification).toEqual({recipient_id:preference.recipient_id});
 expect(Object.keys(request).sort()).toEqual(['actor','brand','task','taskAttempted']);
 vi.mocked(createValidationTask).mockImplementation(async()=>{expect(getPendingValidation('owner','brand-1')?.taskAttempted).toBe(true);return task as never;});
 await resumeValidationSubmission('owner','brand-1',request,signal());
 expect(createValidationTask).toHaveBeenCalledWith('owner','brand-1',request.task,true,expect.any(AbortSignal));
 expect(saveTaskNotification).not.toHaveBeenCalled();expect(getPendingValidation('owner','brand-1')).toBeNull();
});
it('retains original atomic task identity after uncertainty and recovers without second creation',async()=>{
 const request=startValidationSubmission('owner','brand-1',body,preference);const original=JSON.stringify(request.task);
 vi.mocked(createValidationTask).mockRejectedValueOnce(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'));
 vi.mocked(getOperation).mockRejectedValueOnce(new ApiError(404,'RESOURCE_NOT_FOUND'));
 await expect(resumeValidationSubmission('owner','brand-1',request,signal())).rejects.toMatchObject({outcome:'UNKNOWN'});
 expect(JSON.stringify(getPendingValidation('owner','brand-1')!.task)).toBe(original);
 vi.mocked(createValidationTask).mockResolvedValueOnce(task as never);
 await resumeValidationSubmission('owner','brand-1',getPendingValidation('owner','brand-1')!,signal());
 expect(createValidationTask).toHaveBeenLastCalledWith('owner','brand-1',request.task,false,expect.any(AbortSignal));
 expect(saveTaskNotification).not.toHaveBeenCalled();
});
it.each(['UNKNOWN','PENDING','missing'])('keeps pending unchanged after %s, without outcome acknowledgement',async state=>{
 const request=startValidationSubmission('owner','brand-1',body);
 vi.mocked(createValidationTask).mockRejectedValue(new ApiError(202,'HTTP_202','','UNKNOWN'));
 if(state==='missing')vi.mocked(getOperation).mockRejectedValue(new ApiError(404,'RESOURCE_NOT_FOUND'));else vi.mocked(getOperation).mockResolvedValue({...rejected(request.task.operationId),state} as never);
 await expect(resumeValidationSubmission('owner','brand-1',request,signal())).rejects.toThrow();
 expect(getPendingValidation('owner','brand-1')).not.toBeNull();expect(confirmOperation).not.toHaveBeenCalled();
});
it('acknowledges definite NOT_APPLIED then archives before unlocking, with no automatic new task',async()=>{
 const request=startValidationSubmission('owner','brand-1',body),id=request.task.operationId;
 vi.mocked(createValidationTask).mockRejectedValue(new ApiError(409,'OPERATION_NOT_APPLIED'));
 vi.mocked(getOperation).mockResolvedValue(rejected(id) as never);vi.mocked(confirmOperation).mockResolvedValue(acknowledged(id) as never);
 await expect(resumeValidationSubmission('owner','brand-1',request,signal())).rejects.toThrow('任务未创建，请调整后重新提交');
 expect(confirmOperation).toHaveBeenCalledWith('owner',id,'OUTCOME_ACKNOWLEDGED',expect.any(AbortSignal));
 expect(getPendingValidation('owner','brand-1')).toBeNull();
 const history=JSON.parse(localStorage.getItem('ops-platform-validation:owner:brand-1:not-applied:'+id)!);
 expect(history.submission.task.operationId).toBe(id);expect(history.receipt.state).toBe('NOT_APPLIED');
 expect(createValidationTask).toHaveBeenCalledTimes(1);
 const next=startValidationSubmission('owner','brand-1',body);expect(next.task.operationId).not.toBe(id);expect(createValidationTask).toHaveBeenCalledTimes(1);
});
it('uses an already acknowledged definitive receipt without repeating ACK',async()=>{
 const request=startValidationSubmission('owner','brand-1',body);
 vi.mocked(createValidationTask).mockRejectedValue(new Error('first response lost'));
 vi.mocked(getOperation).mockResolvedValue(acknowledged(request.task.operationId) as never);
 await expect(resumeValidationSubmission('owner','brand-1',request,signal())).rejects.toThrow('任务未创建');
 expect(confirmOperation).not.toHaveBeenCalled();expect(getPendingValidation('owner','brand-1')).toBeNull();
});
it.each([{operation_type:'other'},{operation_id:'80000000-0000-4000-8000-000000000099'},{available_acknowledgement_mode:'OBJECT_VERIFIED'}])('does not release for wrong receipt identity or mode',async delta=>{
 const request=startValidationSubmission('owner','brand-1',body);
 vi.mocked(createValidationTask).mockRejectedValue(new Error('original failure'));
 vi.mocked(getOperation).mockResolvedValue({...rejected(request.task.operationId),...delta} as never);
 await expect(resumeValidationSubmission('owner','brand-1',request,signal())).rejects.toThrow();
 expect(getPendingValidation('owner','brand-1')).not.toBeNull();expect(confirmOperation).not.toHaveBeenCalled();
});
it('retains active pending when ACK fails or archive storage fails',async()=>{
 const request=startValidationSubmission('owner','brand-1',body);
 vi.mocked(createValidationTask).mockRejectedValue(new Error('original failure'));
 vi.mocked(getOperation).mockResolvedValue(rejected(request.task.operationId) as never);
 vi.mocked(confirmOperation).mockRejectedValueOnce(new Error('ACK failed'));
 await expect(resumeValidationSubmission('owner','brand-1',request,signal())).rejects.toThrow('ACK failed');
 expect(getPendingValidation('owner','brand-1')).not.toBeNull();
 vi.mocked(confirmOperation).mockResolvedValueOnce(acknowledged(request.task.operationId) as never);
 const original=Storage.prototype.setItem;
 vi.spyOn(Storage.prototype,'setItem').mockImplementation(function(this:Storage,k:string,v:string){if(k.includes(':not-applied:'))throw new Error('quota');return original.call(this,k,v);});
 await expect(resumeValidationSubmission('owner','brand-1',getPendingValidation('owner','brand-1')!,signal())).rejects.toThrow();
 expect(getPendingValidation('owner','brand-1')).not.toBeNull();
});
it('refuses duplicate starts, corrupt storage, cross-actor scope and edited original requests',async()=>{
 const request=startValidationSubmission('owner','brand-1',body);
 expect(()=>startValidationSubmission('owner','brand-1',body)).toThrow();
 await expect(resumeValidationSubmission('other','brand-1',request,signal())).rejects.toThrow();
 request.task.body.display_name='篡改';await expect(resumeValidationSubmission('owner','brand-1',request,signal())).rejects.toThrow();
 localStorage.setItem('ops-platform-validation:owner:brand-1','broken');expect(()=>getPendingValidation('owner','brand-1')).toThrow();
 expect(createValidationTask).not.toHaveBeenCalled();
});
it('rejects unavailable storage, group recipient and multiple notification input sources before creating',()=>{
 const set=vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw new Error('quota');});
 expect(()=>startValidationSubmission('owner','brand-1',body)).toThrow();set.mockRestore();
 expect(()=>startValidationSubmission('owner','brand-1',body,{...preference,kind:'group'})).toThrow();
 expect(()=>startValidationSubmission('owner','brand-1',{...body,notification:{recipient_id:preference.recipient_id}} as never,preference)).toThrow();
 expect(createValidationTask).not.toHaveBeenCalled();expect(saveTaskNotification).not.toHaveBeenCalled();
});

it.each([true,false])('关闭窗口后仅在首查确实未提交时保留原编号继续，未提交=%s',async before=>{
 const request=startValidationSubmission('owner','brand-1',body);
 const original=JSON.stringify(request.task);
 const controller=new AbortController();
 vi.mocked(createValidationTask).mockImplementationOnce(async()=>{
   controller.abort();throw before?new ValidationLookupInterrupted():controller.signal.reason;
 });
 await expect(resumeValidationSubmission('owner','brand-1',request,controller.signal)).rejects.toThrow();
 const saved=getPendingValidation('owner','brand-1')!;
 expect(JSON.stringify(saved.task)).toBe(original);
 expect(saved.taskAttempted).toBe(!before);
 expect(saved).toEqual(request);
 vi.mocked(createValidationTask).mockResolvedValueOnce(task as never);
 await resumeValidationSubmission('owner','brand-1',saved,signal());
 expect(vi.mocked(createValidationTask).mock.calls[1][3]).toBe(before);
});

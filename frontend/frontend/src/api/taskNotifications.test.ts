import {afterEach,expect,it,vi} from 'vitest';
import {ApiError,coreRequest} from './core';
import {confirmOperation,getOperation} from './operations';
import {readTaskNotification,saveTaskNotification,type NotificationRequest} from './taskNotifications';
vi.mock('./core',async load=>({...await load<typeof import('./core')>(),coreRequest:vi.fn()}));
vi.mock('./operations',()=>({getOperation:vi.fn(),confirmOperation:vi.fn(),operationReceiptsChanged:'portal-operation-receipts-changed'}));
afterEach(()=>vi.resetAllMocks());
const request:NotificationRequest={operationId:'80000000-0000-4000-8000-000000000001',
  idempotencyKey:'80000000-0000-4000-8000-000000000002',
  preference:{enabled:true,kind:'person',recipient_id:'80000000-0000-4000-8000-000000000003'}};
const row={notification_id:'a'.repeat(32),execution_id:'exec-1',recipient_id:request.preference.recipient_id,
  trigger:'REMINDER',event_revision:0,revision:1,enabled:true,remind_at:'2026-12-06T03:00:00Z',immediate:true,status:'PENDING'};
const receipt={operation_id:request.operationId,operation_type:'task-notification.create',state:'COMMITTED',
  result_ref:{type:'task-notification',id:row.notification_id,execution_id:'exec-1'}};
const signal=()=>new AbortController().signal;
it('submits immediate preference without an invented timestamp and reads the committed object',async()=>{
  vi.mocked(getOperation).mockRejectedValueOnce(new ApiError(404,'RESOURCE_NOT_FOUND')).mockResolvedValueOnce(receipt as never);
  vi.mocked(coreRequest).mockResolvedValueOnce(row).mockResolvedValueOnce(row);
  await expect(saveTaskNotification('owner','exec-1',request,signal())).resolves.toEqual(row);
  expect(coreRequest).toHaveBeenNthCalledWith(1,'/me/executions/exec-1/notifications',expect.objectContaining({
    method:'POST',operationId:request.operationId,idempotencyKey:request.idempotencyKey,body:{recipient_id:request.preference.recipient_id}}));
});
it('recovers a committed operation by reading, without another POST',async()=>{
  vi.mocked(getOperation).mockResolvedValue(receipt as never);
  vi.mocked(coreRequest).mockResolvedValue(row);
  await saveTaskNotification('owner','exec-1',request,signal());
  expect(confirmOperation).toHaveBeenCalledWith('owner',request.operationId,'OBJECT_VERIFIED',expect.any(AbortSignal));
  expect(coreRequest).toHaveBeenCalledOnce();
  expect(vi.mocked(coreRequest).mock.calls[0][1]?.method).toBeUndefined();
});
it.each(['PENDING','UNKNOWN','NOT_APPLIED'])('does not replay a %s receipt',async state=>{
  vi.mocked(getOperation).mockResolvedValue({...receipt,state} as never);
  if(state==='NOT_APPLIED')await expect(saveTaskNotification('owner','exec-1',request,signal())).rejects.toMatchObject({step:'notification',operationId:request.operationId});
  else await expect(saveTaskNotification('owner','exec-1',request,signal())).rejects.toBeInstanceOf(ApiError);
  expect(coreRequest).not.toHaveBeenCalled();
});
it('retains a lost write outcome until the original receipt can be read',async()=>{
  vi.mocked(getOperation).mockRejectedValueOnce(new ApiError(404,'RESOURCE_NOT_FOUND'));
  vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'));
  await expect(saveTaskNotification('owner','exec-1',request,signal())).rejects.toMatchObject({outcome:'UNKNOWN'});
  vi.mocked(getOperation).mockResolvedValue(receipt as never);
  vi.mocked(coreRequest).mockResolvedValue(row);
  await saveTaskNotification('owner','exec-1',request,signal());
  expect(vi.mocked(coreRequest).mock.calls.filter(([,opts])=>opts?.method==='POST')).toHaveLength(1);
});
it.each([{recipient_id:'80000000-0000-4000-8000-000000000004'},{immediate:false},{execution_id:'exec-2'}])(
  'rejects a readback that belongs to a different preference or execution',async mismatch=>{
    vi.mocked(getOperation).mockResolvedValue(receipt as never);
    vi.mocked(coreRequest).mockResolvedValue({...row,...mismatch});
    await expect(saveTaskNotification('owner','exec-1',request,signal())).rejects.toBeInstanceOf(ApiError);
});
it('sends and verifies the exact scheduled reminder instant',async()=>{
  const scheduled={...request,preference:{...request.preference,remind_at:'2099-01-01T12:00:00Z'}};
  vi.mocked(getOperation).mockRejectedValueOnce(new ApiError(404,'RESOURCE_NOT_FOUND')).mockResolvedValue(receipt as never);
  vi.mocked(coreRequest).mockResolvedValue({...row,immediate:false,remind_at:scheduled.preference.remind_at});
  await saveTaskNotification('owner','exec-1',scheduled,signal());
  expect(vi.mocked(coreRequest).mock.calls[0][1]?.body).toEqual({recipient_id:request.preference.recipient_id,remind_at:scheduled.preference.remind_at});
});
it('reads suppression as suppression rather than delivery',async()=>{
  vi.mocked(coreRequest).mockResolvedValue({...row,status:'SUPPRESSED',enabled:false});
  expect((await readTaskNotification('exec-1',signal())).status).toBe('SUPPRESSED');
});
it('本人重复和附加人重复在取回执前拒绝',async()=>{
  const extra=crypto.randomUUID();
  for(const additional_recipient_ids of [[row.recipient_id],[extra,extra]]){
    const preference={...request.preference,include_result:true as const,additional_recipient_ids};
    await expect(saveTaskNotification('owner','exec-1',{...request,preference},signal())).rejects.toMatchObject({status:422});
  }
  expect(getOperation).not.toHaveBeenCalled();
  expect(coreRequest).not.toHaveBeenCalled();
});
it('已尝试提交但回执仍缺失，不再次提交',async()=>{
  vi.mocked(getOperation).mockRejectedValueOnce(new ApiError(404,'RESOURCE_NOT_FOUND'));
  await expect(saveTaskNotification('owner','exec-1',request,signal(),()=>{throw Error('待确认');})).rejects.toThrow('待确认');
  expect(coreRequest).not.toHaveBeenCalled();
});

it('多人结果提醒保存全部接收人，回读不一致时禁止确认',async()=>{
  const extra=crypto.randomUUID();
  const options={include_result:true as const,additional_recipient_ids:[extra]};
  const multi={...request,preference:{...request.preference,...options}};
  vi.mocked(getOperation).mockRejectedValueOnce(new ApiError(404,'RESOURCE_NOT_FOUND')).mockResolvedValue(receipt as never);
  vi.mocked(coreRequest).mockResolvedValueOnce({...row,...options}).mockResolvedValueOnce(row);
  await expect(saveTaskNotification('owner','exec-1',multi,signal())).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
  expect(vi.mocked(coreRequest).mock.calls[0][1]?.body).toEqual({recipient_id:row.recipient_id,...options});
  expect(confirmOperation).not.toHaveBeenCalled();
  vi.mocked(coreRequest).mockResolvedValueOnce({...row,...options});
  await saveTaskNotification('owner','exec-1',multi,signal());
  expect(confirmOperation).toHaveBeenCalledTimes(1);
});

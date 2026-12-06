import {afterEach,expect,it,vi} from 'vitest';
import {coreRequest} from './core';
import {confirmOperation,receiptOccupiesGate} from './operations';
vi.mock('./core',async load=>({...await load<typeof import('./core')>(),coreRequest:vi.fn()}));
afterEach(()=>vi.resetAllMocks());
const id='80000000-0000-4000-8000-000000000001';
const current={operation_id:id,operation_type:'task-notification.create',state:'COMMITTED',
  acknowledgement_state:'UNACKNOWLEDGED',acknowledgement_mode:null,available_acknowledgement_mode:'OBJECT_VERIFIED',
  acknowledgement_reason:null,acknowledged_at:null,acknowledged_by:null,created_at:'2026-12-06T03:00:00Z',updated_at:'2026-12-06T03:00:00Z',
  result_ref:{type:'task-notification',id:'a'.repeat(32),execution_id:'exec-1',employee_id:'owner',revision:1}};
const confirmed={...current,acknowledgement_state:'ACKNOWLEDGED',acknowledgement_mode:'OBJECT_VERIFIED',available_acknowledgement_mode:null,
  acknowledgement_reason:'',acknowledged_at:'2026-12-06T03:01:00Z',acknowledged_by:'owner'};
it('reads the notification object and confirms its receipt to release the write gate',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce(current).mockResolvedValueOnce({notification_id:'a'.repeat(32),execution_id:'exec-1',revision:2})
    .mockResolvedValueOnce(confirmed);
  const signal=new AbortController().signal;
  const receipt=await confirmOperation('owner',id,'OBJECT_VERIFIED',signal);
  expect(receiptOccupiesGate(receipt)).toBe(false);
  expect(coreRequest).toHaveBeenNthCalledWith(2,'/me/executions/exec-1/notifications',{signal});
  expect(coreRequest).toHaveBeenNthCalledWith(3,`/operations/${id}/acknowledgement`,{method:'PUT',body:{mode:'OBJECT_VERIFIED'},signal});
});
it.each([{execution_id:'exec-other',revision:2},{execution_id:'exec-1',revision:0}])('does not acknowledge a mismatched notification object',async mismatch=>{
  vi.mocked(coreRequest).mockResolvedValueOnce(current).mockResolvedValueOnce({notification_id:'a'.repeat(32),...mismatch});
  await expect(confirmOperation('owner',id,'OBJECT_VERIFIED',new AbortController().signal)).rejects.toThrow();
  expect(vi.mocked(coreRequest).mock.calls.some(([,options])=>options?.method==='PUT')).toBe(false);
});

it('verifies a task name by its own metadata revision and acknowledges the write',async()=>{
  const nameReceipt={...current,operation_type:'execution.display-name.update',
    result_ref:{type:'execution-display-name',id:'exec-1',employee_id:'owner',revision:1}};
  vi.mocked(coreRequest).mockResolvedValueOnce(nameReceipt).mockResolvedValueOnce({execution_id:'exec-1',display_name:'核对资料',revision:1})
    .mockResolvedValueOnce({...confirmed,operation_type:nameReceipt.operation_type,result_ref:nameReceipt.result_ref});
  const signal=new AbortController().signal;
  const result=await confirmOperation('owner',id,'OBJECT_VERIFIED',signal);
  expect(receiptOccupiesGate(result)).toBe(false);
  expect(coreRequest).toHaveBeenNthCalledWith(2,'/me/executions/exec-1/display-name',{signal});
});

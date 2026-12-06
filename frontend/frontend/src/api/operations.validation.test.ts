import {afterEach,expect,it,vi} from 'vitest';
import {coreRequest} from './core';
import {confirmOperation} from './operations';
vi.mock('./core',async load=>({...await load<typeof import('./core')>(),coreRequest:vi.fn()}));
afterEach(()=>vi.resetAllMocks());
const id='80000000-0000-4000-8000-000000000001';
const receipt={operation_id:id,operation_type:'platform-validation.task.create',state:'COMMITTED',acknowledgement_state:'UNACKNOWLEDGED',acknowledgement_mode:null,available_acknowledgement_mode:'OBJECT_VERIFIED',acknowledgement_reason:null,acknowledged_at:null,acknowledged_by:null,created_at:'2026-12-06T03:00:00Z',updated_at:'2026-12-06T03:00:00Z',result_ref:{type:'platform-validation-task',id:'exec-1',employee_id:'owner',brand_id:'brand-1',module_id:'P1',application_id:'platform-validation',revision:1}};
const task={execution_id:'exec-1',employee_id:'owner',brand_id:'brand-1',application_id:'platform-validation',source_application:'ops-platform-validation',synthetic_acceptance:true,revision:2};
it('verifies persisted actor, brand, application and source before sending ACK',async()=>{
 vi.mocked(coreRequest).mockResolvedValueOnce(receipt).mockResolvedValueOnce(task).mockResolvedValueOnce({...receipt,acknowledgement_state:'ACKNOWLEDGED',acknowledgement_mode:'OBJECT_VERIFIED',available_acknowledgement_mode:null,acknowledged_at:'2026-12-06T03:01:00Z',acknowledged_by:'owner',acknowledgement_reason:'OBJECT_READBACK_VERIFIED'});
 await confirmOperation('owner',id,'OBJECT_VERIFIED',new AbortController().signal);
 expect(coreRequest).toHaveBeenNthCalledWith(2,'/me/platform-validation/tasks/exec-1',expect.anything());
 expect(vi.mocked(coreRequest).mock.calls.filter(([,o])=>o?.method==='PUT')).toHaveLength(1);
});
it.each([{employee_id:'other'},{brand_id:'other'},{application_id:'other'},{source_application:'ops-p1-data'},{synthetic_acceptance:false},{execution_id:'other'},{revision:0}])('does not ACK mismatched persisted task scope',async delta=>{
 vi.mocked(coreRequest).mockResolvedValueOnce(receipt).mockResolvedValueOnce({...task,...delta});
 await expect(confirmOperation('owner',id,'OBJECT_VERIFIED',new AbortController().signal)).rejects.toThrow();
 expect(vi.mocked(coreRequest).mock.calls.some(([,o])=>o?.method==='PUT')).toBe(false);
});

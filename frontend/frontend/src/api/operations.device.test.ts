import {afterEach,expect,it,vi} from 'vitest';
import {coreRequest} from './core';
import {confirmOperation} from './operations';
vi.mock('./core',async load=>({...await load<typeof import('./core')>(),coreRequest:vi.fn()}));
afterEach(()=>vi.resetAllMocks());
const id='80000000-0000-4000-8000-000000000001',binding='b'.repeat(32);
const receipt={operation_id:id,operation_type:'employee-device.approve',state:'COMMITTED',acknowledgement_state:'UNACKNOWLEDGED',acknowledgement_mode:null,available_acknowledgement_mode:'OBJECT_VERIFIED',acknowledgement_reason:null,acknowledged_at:null,acknowledged_by:null,created_at:'2026-12-06T03:00:00Z',updated_at:'2026-12-06T03:00:00Z',result_ref:{type:'employee-device-binding',id:binding,employee_id:'owner',revision:1}};
it('我的操作核对本人设备再确认，关闭连接功能后仍可恢复旧回执',async()=>{
 vi.mocked(coreRequest).mockResolvedValueOnce(receipt).mockResolvedValueOnce({binding_id:binding,employee_id:'owner',revision:2}).mockResolvedValueOnce({...receipt,acknowledgement_state:'ACKNOWLEDGED',acknowledgement_mode:'OBJECT_VERIFIED',available_acknowledgement_mode:null,acknowledged_at:'2026-12-06T03:01:00Z',acknowledged_by:'owner',acknowledgement_reason:'OBJECT_READBACK_VERIFIED'});
 await confirmOperation('owner',id,'OBJECT_VERIFIED',new AbortController().signal);
 expect(coreRequest).toHaveBeenNthCalledWith(2,'/me/device-bindings/'+binding,expect.anything());
 expect(vi.mocked(coreRequest).mock.calls.filter(([,o])=>o?.method==='PUT')).toHaveLength(1);
});
it.each([{employee_id:'other'},{binding_id:'other'},{revision:0}])('对象不符不确认',async delta=>{
 vi.mocked(coreRequest).mockResolvedValueOnce(receipt).mockResolvedValueOnce({binding_id:binding,employee_id:'owner',revision:1,...delta});
 await expect(confirmOperation('owner',id,'OBJECT_VERIFIED',new AbortController().signal)).rejects.toThrow();
 expect(vi.mocked(coreRequest).mock.calls.some(([,o])=>o?.method==='PUT')).toBe(false);
});
it('回执归属他人时不读取设备，不确认',async()=>{
 vi.mocked(coreRequest).mockResolvedValueOnce({...receipt,result_ref:{...receipt.result_ref,employee_id:'other'}});
 await expect(confirmOperation('owner',id,'OBJECT_VERIFIED',new AbortController().signal)).rejects.toThrow();expect(coreRequest).toHaveBeenCalledTimes(1);
});

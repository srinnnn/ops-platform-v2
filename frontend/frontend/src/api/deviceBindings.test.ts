import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {ApiError,coreRequest} from './core';
import {confirmOperation,getOperation} from './operations';
import {approveDevice,readDeviceApprovalIntent,startDeviceApprovalIntent,validDeviceChallenge,validDeviceName} from './deviceBindings';
vi.mock('./core',async original=>({...await original<typeof import('./core')>(),coreRequest:vi.fn()}));
vi.mock('./operations',async original=>({...await original<typeof import('./operations')>(),getOperation:vi.fn(),confirmOperation:vi.fn()}));
const challenge='AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',binding='b'.repeat(32),resource='c'.repeat(32),actor='employee-1';
const metadata={binding_id:binding,employee_id:actor,device_name:'我的电脑',resource_id:resource,resource_generation:1,approved_at:'2026-12-07T00:00:00Z',redeem_by:'2026-12-07T00:05:00Z',expires_at:'2026-12-07T01:00:00Z',revision:1,revoked:false,redeemed:false};
const signal=()=>new AbortController().signal;
function committed(operation_id:string){return {operation_id,operation_type:'employee-device.approve',state:'COMMITTED',acknowledgement_state:'UNACKNOWLEDGED',result_ref:{type:'employee-device-binding',id:binding,employee_id:actor,revision:1}} as Awaited<ReturnType<typeof getOperation>>;}
beforeEach(()=>localStorage.clear());
afterEach(()=>vi.resetAllMocks());

it('只接受规范挑战和设备名称，拒绝换行、隐藏字符及过长名称',()=>{
 expect(validDeviceChallenge(challenge)).toBe(true);
 for(const value of ['x',challenge+'A','A'.repeat(42)+'B','../'+challenge])expect(validDeviceChallenge(value)).toBe(false);
 for(const value of ['',' 名称','名称\n','名\u200b称','a'.repeat(81)])expect(validDeviceName(value)).toBe(false);
 expect(validDeviceName('员工电脑😀')).toBe(true);
});
it('首次批准只提交一次，逐项核对本人绑定及回执后确认；保留原请求防刷新重复',async()=>{
 const intent=startDeviceApprovalIntent(actor,challenge,'我的电脑');
 vi.mocked(getOperation).mockRejectedValueOnce(new ApiError(404,'RESOURCE_NOT_FOUND')).mockResolvedValueOnce(committed(intent.operationId));
 vi.mocked(coreRequest).mockResolvedValueOnce(metadata).mockResolvedValueOnce(metadata);
 await expect(approveDevice(intent,signal())).resolves.toEqual(metadata);
 expect(coreRequest).toHaveBeenNthCalledWith(1,'/me/device-bindings/approvals',expect.objectContaining({method:'POST',body:{code_challenge:challenge,device_name:'我的电脑'},operationId:intent.operationId,idempotencyKey:intent.idempotencyKey}));
 expect(confirmOperation).toHaveBeenCalledWith(actor,intent.operationId,'OBJECT_VERIFIED',expect.any(AbortSignal));
 const prior=readDeviceApprovalIntent(actor,challenge)!;
 expect(prior.attempted).toBe(true);
 expect(()=>startDeviceApprovalIntent(actor,challenge,'我的电脑')).toThrow();
 expect(JSON.stringify(prior)).not.toContain('code_verifier');
});
it('提交失响应后恢复原回执，不生成新请求、不重发POST',async()=>{
 const intent=startDeviceApprovalIntent(actor,challenge,'我的电脑');
 vi.mocked(getOperation).mockRejectedValueOnce(new ApiError(404,'RESOURCE_NOT_FOUND')).mockRejectedValueOnce(new ApiError(0,'NETWORK_UNAVAILABLE'));
 vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'));
 await expect(approveDevice(intent,signal())).rejects.toThrow();
 const prior=readDeviceApprovalIntent(actor,challenge)!;
 vi.mocked(getOperation).mockResolvedValueOnce(committed(prior.operationId));
 vi.mocked(coreRequest).mockResolvedValueOnce(metadata);
 await expect(approveDevice(prior,signal())).resolves.toEqual(metadata);
 expect(vi.mocked(coreRequest).mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1);
});
it('原请求结果仍为404时禁止重发',async()=>{
 const intent=startDeviceApprovalIntent(actor,challenge,'我的电脑');
 vi.mocked(getOperation).mockRejectedValue(new ApiError(404,'RESOURCE_NOT_FOUND'));
 vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'));
 await expect(approveDevice(intent,signal())).rejects.toThrow();
 await expect(approveDevice(readDeviceApprovalIntent(actor,challenge)!,signal())).rejects.toThrow('操作结果未知');
 expect(coreRequest).toHaveBeenCalledTimes(1);
 expect(confirmOperation).not.toHaveBeenCalled();
});
it.each([{employee_id:'other'},{binding_id:'d'.repeat(32)},{resource_generation:0},{device_name:'other'},{revision:0},{redeem_by:'2026-12-08T00:00:00Z'}])('绑定对象不匹配时不确认回执',async delta=>{
 const intent=startDeviceApprovalIntent(actor,challenge,'我的电脑');
 vi.mocked(getOperation).mockResolvedValueOnce(committed(intent.operationId));
 vi.mocked(coreRequest).mockResolvedValueOnce({...metadata,...delta});
 await expect(approveDevice(intent,signal())).rejects.toThrow();expect(confirmOperation).not.toHaveBeenCalled();
});
it.each(['PENDING','UNKNOWN'])('原回执%s时只读取、不批准、不确认',async state=>{
 const intent=startDeviceApprovalIntent(actor,challenge,'我的电脑');
 vi.mocked(getOperation).mockResolvedValueOnce({...committed(intent.operationId),state} as Awaited<ReturnType<typeof getOperation>>);
 await expect(approveDevice(intent,signal())).rejects.toThrow('操作结果未知');expect(coreRequest).not.toHaveBeenCalled();expect(confirmOperation).not.toHaveBeenCalled();
});
it('跨员工恢复或损坏的本机请求禁止调用接口',async()=>{
 const intent=startDeviceApprovalIntent(actor,challenge,'我的电脑');
 await expect(approveDevice({...intent,actor:'other'},signal())).rejects.toThrow();
 localStorage.setItem('ops-device-approval:'+actor+':'+challenge,'{"broken":true}');
 expect(()=>readDeviceApprovalIntent(actor,challenge)).toThrow();expect(getOperation).not.toHaveBeenCalled();
});

it.each([false,true])('Chrome 单独确认定时授权，回读原请求不再提交 %s',async scheduled=>{
 const intent=startDeviceApprovalIntent(actor,challenge,'我的电脑',scheduled,'chrome');
 const extra={client:'chrome',...(scheduled?{scheduled_reviews:true}:{})};
 vi.mocked(getOperation).mockRejectedValueOnce(new ApiError(404,'RESOURCE_NOT_FOUND')).mockResolvedValue(committed(intent.operationId));
 vi.mocked(coreRequest).mockResolvedValue({...metadata,...extra});
 await approveDevice(intent,signal());await approveDevice(readDeviceApprovalIntent(actor,challenge)!,signal());
 const posts=vi.mocked(coreRequest).mock.calls.filter(([,options])=>options?.method==='POST');
 expect(posts).toHaveLength(1);
 expect(posts[0][1]?.body).toEqual({code_challenge:challenge,device_name:'我的电脑',expected_employee_id:actor,...extra});
});
it.each([{client:'chrome'},{scheduled_reviews:true},{client:'native',scheduled_reviews:true}])('扩展来源或定时登记回读不一致时不确认',async extra=>{
 const intent=startDeviceApprovalIntent(actor,challenge,'我的电脑',true,'chrome');
 vi.mocked(getOperation).mockResolvedValue(committed(intent.operationId));
 vi.mocked(coreRequest).mockResolvedValue({...metadata,...extra});
 await expect(approveDevice(intent,signal())).rejects.toThrow();
 expect(confirmOperation).not.toHaveBeenCalled();
});

it.each([0,401])('首次核对遇到 %s 不标记已发送，重新打开可用原请求确认一次',async status=>{
 const intent=startDeviceApprovalIntent(actor,challenge,'我的电脑',true,'chrome');
 vi.mocked(getOperation).mockRejectedValueOnce(new ApiError(status,'NETWORK_UNAVAILABLE'));
 await expect(approveDevice(intent,signal())).rejects.toThrow();
 expect(coreRequest).not.toHaveBeenCalled();
 const prior=readDeviceApprovalIntent(actor,challenge)!;
 expect(prior.attempted).toBe(false);expect(prior.operationId).toBe(intent.operationId);
 vi.mocked(getOperation).mockRejectedValueOnce(new ApiError(404,'RESOURCE_NOT_FOUND')).mockResolvedValueOnce(committed(intent.operationId));
 vi.mocked(coreRequest).mockResolvedValue({...metadata,client:'chrome',scheduled_reviews:true});
 await approveDevice(prior,signal());
 expect(vi.mocked(coreRequest).mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1);
});
it('首次核对后、真正提交前已取消，重新打开不误报未知结果',async()=>{
 const intent=startDeviceApprovalIntent(actor,challenge,'我的电脑',false,'chrome'),controller=new AbortController();
 vi.mocked(getOperation).mockImplementationOnce(async()=>{controller.abort();throw new ApiError(404,'RESOURCE_NOT_FOUND');});
 await expect(approveDevice(intent,controller.signal)).rejects.toThrow();
 expect(readDeviceApprovalIntent(actor,challenge)?.attempted).toBe(false);
 expect(coreRequest).not.toHaveBeenCalled();
});
it('确认未生效后等待本人再次确认，同一设备和范围重新提交一次',async()=>{
 const intent=startDeviceApprovalIntent(actor,challenge,'我的电脑',true,'chrome');
 const original=intent.operationId;
 vi.mocked(getOperation).mockRejectedValueOnce(new ApiError(404,'RESOURCE_NOT_FOUND'))
   .mockResolvedValueOnce({...committed(original),state:'NOT_APPLIED',result_ref:undefined} as Awaited<ReturnType<typeof getOperation>>);
 vi.mocked(coreRequest).mockResolvedValue({...metadata,client:'chrome',scheduled_reviews:true});
 await expect(approveDevice(intent,signal())).rejects.toThrow('未生效');
 expect(coreRequest).toHaveBeenCalledTimes(1);
 const retry=readDeviceApprovalIntent(actor,challenge)!;
 expect(retry).toMatchObject({attempted:false,challenge,scheduled_reviews:true,client:'chrome'});
 expect(retry.operationId).not.toBe(original);
 vi.mocked(getOperation).mockRejectedValueOnce(new ApiError(404,'RESOURCE_NOT_FOUND')).mockResolvedValueOnce(committed(retry.operationId));
 await approveDevice(retry,signal());
 expect(vi.mocked(coreRequest).mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(2);
});

it('已明确请求未提交且查无回执，保留同一个原提交键供人工再次确认',async()=>{
 const intent=startDeviceApprovalIntent(actor,challenge,'我的电脑',false,'chrome');
 vi.mocked(getOperation).mockRejectedValue(new ApiError(404,'RESOURCE_NOT_FOUND'));
 vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(401,'UNAUTHENTICATED','','NOT_APPLIED'));
 await expect(approveDevice(intent,signal())).rejects.toThrow('连接未提交');
 expect(readDeviceApprovalIntent(actor,challenge)).toEqual({...intent,attempted:false});
 expect(coreRequest).toHaveBeenCalledTimes(1);
});

it('离线后原浏览器的审批结果未知，重新打开只查原回执',async()=>{
 const intent=startDeviceApprovalIntent(actor,challenge,'我的电脑',true,'chrome');
 vi.mocked(getOperation).mockRejectedValue(new ApiError(404,'RESOURCE_NOT_FOUND'));
 vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'));
 await expect(approveDevice(intent,signal())).rejects.toThrow('操作结果未知');
 const prior=readDeviceApprovalIntent(actor,challenge)!;
 expect(prior).toMatchObject({operationId:intent.operationId,attempted:true,client:'chrome',scheduled_reviews:true});
 await expect(approveDevice(prior,signal())).rejects.toThrow('操作结果未知');
 expect(coreRequest).toHaveBeenCalledTimes(1);
 expect(confirmOperation).not.toHaveBeenCalled();
});

it('损坏的员工机登记不能沿用浏览器的预约授权',()=>{
 const prior=startDeviceApprovalIntent(actor,challenge,'我的电脑');
 localStorage.setItem('ops-device-approval:'+actor+':'+challenge,JSON.stringify({...prior,scheduled_reviews:true}));
 expect(()=>readDeviceApprovalIntent(actor,challenge)).toThrow();
});

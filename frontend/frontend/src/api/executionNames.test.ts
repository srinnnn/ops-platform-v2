import {afterEach,expect,it,vi} from 'vitest';
import {ApiError,coreRequest} from './core';
import {confirmOperation,getOperation} from './operations';
import {isExecutionNameRequest,saveExecutionName,validExecutionName} from './executionNames';
import {taskTitle} from './platformTasks';
vi.mock('./core',async load=>({...await load<typeof import('./core')>(),coreRequest:vi.fn()}));
vi.mock('./operations',()=>({getOperation:vi.fn(),confirmOperation:vi.fn(),operationReceiptsChanged:'receipts-changed'}));
afterEach(()=>vi.resetAllMocks());
const request={operationId:'80000000-0000-4000-8000-000000000001',idempotencyKey:'80000000-0000-4000-8000-000000000002',display_name:'核对今日商品资料'};
const row={execution_id:'ex-1',display_name:request.display_name,revision:1};
const receipt={operation_id:request.operationId,operation_type:'execution.display-name.update',state:'COMMITTED',
  result_ref:{type:'execution-display-name',id:'ex-1',employee_id:'owner',revision:1}};
it('saves only the display name, verifies the original receipt and releases the gate',async()=>{
  vi.mocked(getOperation).mockRejectedValueOnce(new ApiError(404,'RESOURCE_NOT_FOUND')).mockResolvedValue(receipt as never);
  vi.mocked(coreRequest).mockResolvedValue(row);
  const signal=new AbortController().signal;
  await expect(saveExecutionName('owner','ex-1',request,signal)).resolves.toEqual(row);
  expect(coreRequest).toHaveBeenNthCalledWith(1,'/me/executions/ex-1/display-name',{
    method:'PUT',signal,body:{display_name:request.display_name},operationId:request.operationId,idempotencyKey:request.idempotencyKey});
  expect(confirmOperation).toHaveBeenCalledWith('owner',request.operationId,'OBJECT_VERIFIED',signal);
});
it('does not replay an already committed name update after a lost response',async()=>{
  vi.mocked(getOperation).mockResolvedValue(receipt as never);
  vi.mocked(coreRequest).mockResolvedValue(row);
  await saveExecutionName('owner','ex-1',request,new AbortController().signal);
  expect(coreRequest).toHaveBeenCalledOnce();
  expect(vi.mocked(coreRequest).mock.calls[0][1]?.method).toBeUndefined();
});
it.each(['PENDING','UNKNOWN','NOT_APPLIED'])('does not resubmit a %s operation',async state=>{
  vi.mocked(getOperation).mockResolvedValue({...receipt,state} as never);
  if(state==='NOT_APPLIED')await expect(saveExecutionName('owner','ex-1',request,new AbortController().signal)).rejects.toMatchObject({step:'name',operationId:request.operationId});
  else await expect(saveExecutionName('owner','ex-1',request,new AbortController().signal)).rejects.toBeInstanceOf(ApiError);
  expect(coreRequest).not.toHaveBeenCalled();
});
it('refuses a name changed by another operation instead of acknowledging the wrong result',async()=>{
  vi.mocked(getOperation).mockResolvedValue(receipt as never);
  vi.mocked(coreRequest).mockResolvedValue({...row,display_name:'另一项任务'});
  await expect(saveExecutionName('owner','ex-1',request,new AbortController().signal)).rejects.toBeInstanceOf(ApiError);
  expect(confirmOperation).not.toHaveBeenCalled();
});
it.each(['',' 任务','任务 ','a'.repeat(91),'任务\n名称','任务\u007f名称'])('rejects invalid names without writing',name=>{
  expect(validExecutionName(name)).toBe(false);
  expect(isExecutionNameRequest({...request,display_name:name})).toBe(false);
});
it('uses a stored Chinese name without replacing the original identity',()=>{
  const task={task_id:'task-1',execution_id:'ex-1',display_name:request.display_name};
  expect(taskTitle(task)).toBe(request.display_name);
  expect(task.task_id).toBe('task-1');
  expect(taskTitle({...task,display_name:undefined})).toBe('task-1');
});

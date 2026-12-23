import React from 'react';
import {act,cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import EmployeeTaskDetail from './EmployeeTaskDetail';
import {ValidationLookupInterrupted,acknowledgeValidationNotApplied,confirmValidationTask,readValidationTask} from '../api/platformValidation';
import {platformTasksChanged} from '../api/platformTasks';
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'owner'}})}));
vi.mock('../api/platformValidation',async load=>({...await load<typeof import('../api/platformValidation')>(),
  readValidationTask:vi.fn(),confirmValidationTask:vi.fn(),acknowledgeValidationNotApplied:vi.fn()}));
const row={execution_id:'exec-1',task_id:'task-1',brand_id:'brand-1',application_id:'platform-validation',state:'WAITING_FOR_USER',created_at:'2026-12-06T00:00:00Z'};
const task={execution_id:'exec-1',task_id:'task-1',dispatch_state:'WAITING_FOR_USER',revision:8,lease_id:'lease-1',fencing_token:2,event_revision:2};
const key='ops-platform-validation:confirmation:owner:exec-1';
const original={request:{operationId:'80000000-0000-4000-8000-000000000001',idempotencyKey:'80000000-0000-4000-8000-000000000002',body:{expected_revision:8}},attempted:true};
function open(){return render(<EmployeeTaskDetail row={row} brands={[]} apps={[]}/>);}
const rejected={operation_id:original.request.operationId,operation_type:'platform-validation.task.confirm',state:'NOT_APPLIED',
  acknowledgement_state:'ACKNOWLEDGED',acknowledgement_mode:'OUTCOME_ACKNOWLEDGED',acknowledged_at:'2026-12-06T00:00:00Z'};
beforeEach(()=>{
  const held=new Set<string>();
  vi.stubGlobal('navigator',{locks:{request:vi.fn(async(name:string,_options:unknown,run:(lock:object|null)=>unknown)=>{
    if(held.has(name))return run(null);
    held.add(name);
    try{return await run({});}finally{held.delete(name);}
  })}});
  vi.mocked(readValidationTask).mockResolvedValue(task as never);
  vi.mocked(acknowledgeValidationNotApplied).mockResolvedValue(null);
});
afterEach(()=>{cleanup();localStorage.clear();vi.unstubAllGlobals();vi.restoreAllMocks();vi.resetAllMocks();});
it('persists a single confirmation before submitting, then clears only after verified readback',async()=>{
  vi.mocked(confirmValidationTask).mockImplementation(async(_actor,_brand,_execution,request)=>{
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({request,attempted:true});return task as never;
  });
  open();fireEvent.click(await screen.findByRole('button',{name:'确认继续'}));
  await waitFor(()=>expect(confirmValidationTask).toHaveBeenCalledTimes(1));
  expect(confirmValidationTask).toHaveBeenCalledWith('owner','brand-1','exec-1',expect.objectContaining({body:{expected_revision:8}}),true,expect.any(AbortSignal));
  await waitFor(()=>expect(localStorage.getItem(key)).toBeNull());
});
it('resumes the original attempted confirmation after reopening without allowing another write',async()=>{
  localStorage.setItem(key,JSON.stringify(original));vi.mocked(confirmValidationTask).mockRejectedValue(new Error('结果待核实'));
  open();fireEvent.click(await screen.findByRole('button',{name:'核对原确认结果'}));
  expect((await screen.findByRole('alert')).textContent).toContain('结果待核实');
  expect(confirmValidationTask).toHaveBeenCalledWith('owner','brand-1','exec-1',original.request,false,expect.any(AbortSignal));
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(original);
});
it('archives an acknowledged definite rejection before unlocking confirmation, without automatically resubmitting',async()=>{
  localStorage.setItem(key,JSON.stringify(original));vi.mocked(confirmValidationTask).mockRejectedValue(new Error('未生效'));
  vi.mocked(acknowledgeValidationNotApplied).mockResolvedValue(rejected as never);
  open();fireEvent.click(await screen.findByRole('button',{name:'核对原确认结果'}));
  expect((await screen.findByRole('alert')).textContent).toContain('确认未生效');
  expect(localStorage.getItem(key)).toBeNull();
  expect(JSON.parse(localStorage.getItem(key+':not-applied:'+original.request.operationId)!).submission).toEqual(original);
  expect(confirmValidationTask).toHaveBeenCalledTimes(1);expect(screen.getByRole('button',{name:'确认继续'})).toBeTruthy();
});
it('keeps the original request when outcome acknowledgement or history storage fails',async()=>{
  localStorage.setItem(key,JSON.stringify(original));vi.mocked(confirmValidationTask).mockRejectedValue(new Error('未生效'));
  vi.mocked(acknowledgeValidationNotApplied).mockRejectedValue(new Error('确认结果暂时无法核实'));
  open();fireEvent.click(await screen.findByRole('button',{name:'核对原确认结果'}));
  expect((await screen.findByRole('alert')).textContent).toContain('确认结果暂时无法核实');
  expect(localStorage.getItem(key)).not.toBeNull();expect(screen.getByRole('button',{name:'核对原确认结果'})).toBeTruthy();
});
it('refuses malformed UUIDs in a saved confirmation before reading or writing a task',async()=>{
  localStorage.setItem(key,JSON.stringify({...original,request:{...original.request,operationId:'------------------------------------'}}));
  open();expect((await screen.findByRole('alert')).textContent).toContain('无法读取原确认记录');
  expect(readValidationTask).not.toHaveBeenCalled();expect(confirmValidationTask).not.toHaveBeenCalled();
});
it('refreshes the surrounding task list when verified detail has a newer state',async()=>{
  vi.mocked(readValidationTask).mockResolvedValue({...task,dispatch_state:'EXECUTION_COMPLETED',result:{sha256:'a'.repeat(64)}} as never);
  const changed=vi.fn();window.addEventListener(platformTasksChanged,changed);
  try{open();await screen.findByText('结果凭据');expect(changed).toHaveBeenCalledTimes(1);expect(confirmValidationTask).not.toHaveBeenCalled();}
  finally{window.removeEventListener(platformTasksChanged,changed);}
});

it('两个窗口同时点击只发一次确认，结果未知后另一个窗口也不能覆盖原记录',async()=>{
  let reject!:(reason:Error)=>void;
  vi.mocked(confirmValidationTask).mockImplementation(()=>new Promise((_resolve,fail)=>{reject=fail;}));
  const first=within(open().container),second=within(open().container);
  const start=await first.findByRole('button',{name:'确认继续'});
  const stale=await second.findByRole('button',{name:'确认继续'});
  fireEvent.click(start);
  await waitFor(()=>expect(confirmValidationTask).toHaveBeenCalledTimes(1));
  const raw=localStorage.getItem(key);
  expect(raw).toBeTruthy();
  expect(navigator.locks.request).toHaveBeenCalledWith(key,{mode:'exclusive',ifAvailable:true},expect.any(Function));
  fireEvent.click(stale);
  expect((await second.findByRole('alert')).textContent).toContain('其他窗口');
  await act(async()=>{reject(new Error('结果待核实'));});
  expect((await first.findByRole('alert')).textContent).toContain('结果待核实');
  fireEvent.click(stale);
  await waitFor(()=>expect(second.getByRole('alert').textContent).toContain('原确认记录发生变化'));
  expect(localStorage.getItem(key)).toBe(raw);
  expect(confirmValidationTask).toHaveBeenCalledTimes(1);
  expect(acknowledgeValidationNotApplied).toHaveBeenCalledTimes(1);
});

it.each([false,true])('缺少浏览器锁时拒绝确认和核对，保留本机原件（已有记录 %s）',async saved=>{
  vi.stubGlobal('navigator',{});
  const raw=saved?JSON.stringify(original):null;
  if(raw)localStorage.setItem(key,raw);
  open();fireEvent.click(await screen.findByRole('button',{name:saved?'核对原确认结果':'确认继续'}));
  expect((await screen.findByRole('alert')).textContent).toContain('无法防止重复确认');
  expect(localStorage.getItem(key)).toBe(raw);
  expect(confirmValidationTask).not.toHaveBeenCalled();
  expect(acknowledgeValidationNotApplied).not.toHaveBeenCalled();
});

it.each([null,JSON.stringify({...original,attempted:false}),JSON.stringify(original,null,2)])('核对前原件已移除或变化时不重写也不提交 %s',async raw=>{
  localStorage.setItem(key,JSON.stringify(original));
  open();const button=await screen.findByRole('button',{name:'核对原确认结果'});
  if(raw===null)localStorage.removeItem(key);else localStorage.setItem(key,raw);
  fireEvent.click(button);
  expect((await screen.findByRole('alert')).textContent).toContain('原确认记录发生变化');
  expect(localStorage.getItem(key)).toBe(raw);
  expect(confirmValidationTask).not.toHaveBeenCalled();
  expect(acknowledgeValidationNotApplied).not.toHaveBeenCalled();
});

it('旧的未尝试记录原样沿用请求，真正写入前再次核实等待状态',async()=>{
  localStorage.setItem(key,JSON.stringify({...original,attempted:false}));
  vi.mocked(confirmValidationTask).mockRejectedValue(new Error('结果待核实'));
  open();fireEvent.click(await screen.findByRole('button',{name:'核对原确认结果'}));
  await screen.findByRole('alert');
  expect(confirmValidationTask).toHaveBeenCalledWith('owner','brand-1','exec-1',original.request,true,expect.any(AbortSignal));
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(original);
});

it('等待已结束时，未及时刷新的窗口不生成新请求',async()=>{
  open();const button=await screen.findByRole('button',{name:'确认继续'});
  vi.mocked(readValidationTask).mockResolvedValue({...task,dispatch_state:'RUNNING',event_revision:3} as never);
  fireEvent.click(button);
  expect((await screen.findByRole('alert')).textContent).toContain('任务状态已变化');
  expect(localStorage.getItem(key)).toBeNull();
  expect(confirmValidationTask).not.toHaveBeenCalled();
});

it.each(['initial','success','failure','acknowledge'])('在 %s 等待期间原记录被更新时只保留新原件',async phase=>{
  const raw=JSON.stringify({...original,request:{...original.request,operationId:'80000000-0000-4000-8000-000000000003'}});
  if(phase!=='initial')localStorage.setItem(key,JSON.stringify(original));
  open();const button=await screen.findByRole('button',{name:phase==='initial'?'确认继续':'核对原确认结果'});
  if(phase==='initial')vi.mocked(readValidationTask).mockImplementationOnce(async()=>{localStorage.setItem(key,raw);return task as never;});
  vi.mocked(confirmValidationTask).mockImplementation(async()=>{
    if(phase!=='acknowledge')localStorage.setItem(key,raw);
    if(phase==='success')return task as never;
    throw new Error('未生效');
  });
  vi.mocked(acknowledgeValidationNotApplied).mockImplementation(async()=>{localStorage.setItem(key,raw);return rejected as never;});
  fireEvent.click(button);
  expect((await screen.findByRole('alert')).textContent).toContain('原确认记录发生变化');
  expect(localStorage.getItem(key)).toBe(raw);
  expect(localStorage.length).toBe(1);
  expect(confirmValidationTask).toHaveBeenCalledTimes(phase==='initial'?0:1);
  expect(acknowledgeValidationNotApplied).toHaveBeenCalledTimes(phase==='acknowledge'?1:0);
});

it('冲突的未生效历史不能覆盖，未决原件也不能删除',async()=>{
  const history=key+':not-applied:'+original.request.operationId;
  localStorage.setItem(history,'preserved');
  localStorage.setItem(key,JSON.stringify(original));
  vi.mocked(confirmValidationTask).mockRejectedValue(new Error('未生效'));
  vi.mocked(acknowledgeValidationNotApplied).mockResolvedValue(rejected as never);
  open();fireEvent.click(await screen.findByRole('button',{name:'核对原确认结果'}));
  expect((await screen.findByRole('alert')).textContent).toContain('原确认记录发生变化');
  expect(localStorage.getItem(history)).toBe('preserved');
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(original);
});

it('确认已回读而任务还在等待时，旧窗口和重新打开都不会重复确认，状态推进后清除临时记录',async()=>{
  vi.mocked(confirmValidationTask).mockResolvedValue(task as never);
  const first=within(open().container),second=within(open().container);
  const stale=await second.findByRole('button',{name:'确认继续'});
  fireEvent.click(await first.findByRole('button',{name:'确认继续'}));
  await first.findByText(/本机已有确认记录/);
  expect(localStorage.getItem(key)).toBeNull();
  fireEvent.click(stale);
  expect((await second.findByRole('alert')).textContent).toContain('原确认记录发生变化');
  cleanup();
  vi.mocked(readValidationTask).mockResolvedValue({...task,revision:9} as never);
  open();await screen.findByText(/本机已有确认记录/);
  expect(screen.queryByRole('button',{name:'确认继续'})).toBeNull();
  expect(confirmValidationTask).toHaveBeenCalledTimes(1);
  vi.mocked(readValidationTask).mockResolvedValue({...task,dispatch_state:'EXECUTION_COMPLETED',event_revision:5} as never);
  fireEvent(document,new Event('visibilitychange'));
  await waitFor(()=>expect(localStorage.length).toBe(0));
});

it('新租约单独核对，旧确认记录不授权也不阻止新一次等待',async()=>{
  vi.mocked(confirmValidationTask).mockResolvedValue(task as never);
  open();fireEvent.click(await screen.findByRole('button',{name:'确认继续'}));
  await screen.findByText(/本机已有确认记录/);
  const firstKey=localStorage.key(0)!,marker=localStorage.getItem(firstKey);
  cleanup();
  const next={...task,lease_id:'lease-2',fencing_token:3,revision:10};
  vi.mocked(readValidationTask).mockResolvedValue(next as never);
  vi.mocked(confirmValidationTask).mockResolvedValue(next as never);
  open();fireEvent.click(await screen.findByRole('button',{name:'确认继续'}));
  await screen.findByText(/本机已有确认记录/);
  expect(confirmValidationTask).toHaveBeenCalledTimes(2);
  expect(vi.mocked(confirmValidationTask).mock.calls[1][3].body).toEqual({expected_revision:10});
  expect(localStorage.getItem(firstKey)).toBe(marker);
});

it.each([true,false])('授权刷新中止核对后保持原确认，只允许确实没发出的首次请求继续，未发送=%s',async before=>{
  vi.mocked(confirmValidationTask).mockImplementationOnce(async(_a,_b,_id,_r,_first,signal)=>{
    await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));
    throw before?new ValidationLookupInterrupted():signal.reason;
  });
  const view=open();
  fireEvent.click(await screen.findByRole('button',{name:'确认继续'}));
  await waitFor(()=>expect(confirmValidationTask).toHaveBeenCalledOnce());
  const request=JSON.parse(localStorage.getItem(key)!).request;
  await act(async()=>view.unmount());
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({request,attempted:!before});
  vi.mocked(confirmValidationTask).mockResolvedValueOnce(task as never);
  open();
  fireEvent.click(await screen.findByRole('button',{name:'核对原确认结果'}));
  await waitFor(()=>expect(confirmValidationTask).toHaveBeenCalledTimes(2));
  expect(vi.mocked(confirmValidationTask).mock.calls[1].slice(3,5)).toEqual([request,before]);
});

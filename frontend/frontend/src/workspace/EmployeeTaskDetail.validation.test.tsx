import React from 'react';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import EmployeeTaskDetail from './EmployeeTaskDetail';
import {acknowledgeValidationNotApplied,confirmValidationTask,readValidationTask} from '../api/platformValidation';
import {platformTasksChanged} from '../api/platformTasks';
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'owner'}})}));
vi.mock('../api/platformValidation',async load=>({...await load<typeof import('../api/platformValidation')>(),
  readValidationTask:vi.fn(),confirmValidationTask:vi.fn(),acknowledgeValidationNotApplied:vi.fn()}));
const row={execution_id:'exec-1',task_id:'task-1',brand_id:'brand-1',application_id:'platform-validation',state:'WAITING_FOR_USER',created_at:'2026-12-06T00:00:00Z'};
const task={execution_id:'exec-1',task_id:'task-1',dispatch_state:'WAITING_FOR_USER',revision:8};
const key='ops-platform-validation:confirmation:owner:exec-1';
const original={request:{operationId:'80000000-0000-4000-8000-000000000001',idempotencyKey:'80000000-0000-4000-8000-000000000002',body:{expected_revision:8}},attempted:true};
function open(){return render(<EmployeeTaskDetail row={row} brands={[]} apps={[]}/>);}
beforeEach(()=>{vi.mocked(readValidationTask).mockResolvedValue(task as never);vi.mocked(acknowledgeValidationNotApplied).mockResolvedValue(null);});
afterEach(()=>{cleanup();localStorage.clear();vi.restoreAllMocks();vi.resetAllMocks();});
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
  vi.mocked(acknowledgeValidationNotApplied).mockResolvedValue({operation_id:original.request.operationId,operation_type:'platform-validation.task.confirm',state:'NOT_APPLIED',acknowledgement_state:'ACKNOWLEDGED',acknowledgement_mode:'OUTCOME_ACKNOWLEDGED',acknowledged_at:'2026-12-06T00:00:00Z'} as never);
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

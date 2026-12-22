import {act,cleanup,renderHook} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {browserRegistration} from '../api/anfBrowserJobs';
import type {ReviewCollection} from '../api/reviewCollections';
import {useBrowserRegistration} from './useBrowserRegistration';

vi.mock('../api/anfBrowserJobs',()=>({browserRegistration:vi.fn()}));
afterEach(()=>{cleanup();vi.useRealTimers();vi.resetAllMocks();});

const task:ReviewCollection={
  brand_id:'e4df136a99874a164cf5910e8f8921c9',application_id:'p4-anf-hco-review',module_id:'P4',
  employee_id:'owner',task_id:'task-1',execution_id:'exec-1',execution_device:'browser',
  revision:1,state:'QUEUED',review_outcome:'UNKNOWN',collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'},
  review_result:{source_state:'NOT_CONNECTED',outcome:'UNKNOWN'},
};
type Props={task:ReviewCollection;actor:string;known?:'checking'|'registered'};
const initialProps:Props={task,actor:'owner'};
const open=()=>renderHook(({task,actor,known}:Props)=>useBrowserRegistration(task,actor,known),{initialProps});
const check=vi.mocked(browserRegistration);

it.each([3000,5000])('每 %i 毫秒刷新原单时，保留较慢的登记查询，返回后再按需核对',async interval=>{
  vi.useFakeTimers();
  check.mockImplementationOnce(()=>new Promise(resolve=>setTimeout(()=>resolve('missing'),11000)))
    .mockResolvedValueOnce('registered');
  const {rerender,result}=open();
  const signal=check.mock.calls[0][1];
  for(let elapsed=interval;elapsed<11000;elapsed+=interval){
    await act(async()=>{await vi.advanceTimersByTimeAsync(interval);});
    rerender({...initialProps,task:{...task,revision:elapsed}});
    expect(result.current).toBe('checking');
    expect(signal.aborted).toBe(false);
    expect(check).toHaveBeenCalledTimes(1);
  }
  await act(async()=>{await vi.advanceTimersByTimeAsync(11000%interval);});
  expect(result.current).toBe('missing');
  await act(async()=>rerender({...initialProps,task:{...task}}));
  expect(result.current).toBe('registered');
  expect(check).toHaveBeenCalledTimes(2);
});

it('慢查询超时显示待核实，下一轮可重新查询',async()=>{
  vi.useFakeTimers();
  check.mockImplementationOnce(()=>new Promise((_,reject)=>setTimeout(()=>reject(new DOMException('','TimeoutError')),15000)))
    .mockResolvedValue('registered');
  const {rerender,result}=open();
  for(let i=0;i<2;i++){
    await act(async()=>{await vi.advanceTimersByTimeAsync(5000);});
    rerender({...initialProps,task:{...task}});
  }
  await act(async()=>{await vi.advanceTimersByTimeAsync(5000);});
  expect(check).toHaveBeenCalledTimes(1);
  expect(result.current).toBe('unknown');
  await act(async()=>rerender({...initialProps,task:{...task}}));
  expect(result.current).toBe('registered');
});

it.each([
  {actor:'other',task:{...task,employee_id:'other'}},
  {actor:'owner',task:{...task,task_id:'task-2'}},
  {actor:'owner',task:{...task,execution_id:'exec-2'}},
  {actor:'owner',task:{...task,brand_id:'ac21743329a6a4f80f7be4438c19c5ef'}},
])('身份或任务变更后旧结果不能覆盖新查询 %j',async next=>{
  let old!:(status:'registered')=>void;
  check.mockImplementationOnce(()=>new Promise(resolve=>{old=resolve;})).mockResolvedValueOnce('missing');
  const {rerender,result}=open();
  await act(async()=>rerender(next));
  expect(check.mock.calls[0][1].aborted).toBe(true);
  expect(check).toHaveBeenCalledTimes(2);
  await act(async()=>old('registered'));
  expect(result.current).toBe('missing');
});

it('已有登记反馈或离开页面即取消原查询',()=>{
  check.mockImplementation(()=>new Promise(()=>{}));
  const {rerender,result,unmount}=open();
  rerender({...initialProps,known:'registered'});
  expect(check.mock.calls[0][1].aborted).toBe(true);
  expect(result.current).toBe('registered');
  rerender(initialProps);
  expect(check).toHaveBeenCalledTimes(2);
  unmount();
  expect(check.mock.calls[1][1].aborted).toBe(true);
});

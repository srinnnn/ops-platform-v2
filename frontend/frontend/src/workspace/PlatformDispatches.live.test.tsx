import React from 'react';
import {act,cleanup,fireEvent,render,screen} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import PlatformDispatches from './PlatformDispatches';
import {ApiError,coreRequest} from '../api/core';
import {platformTasksChanged} from '../api/platformTasks';
vi.mock('../api/core',async load=>({...await load<typeof import('../api/core')>(),coreRequest:vi.fn()}));
vi.mock('./EmployeeTaskDetail',()=>({default:({row}:{row:{state:string}})=> <p data-state={row.state}>原任务详情</p>}));
vi.mock('../admin/DetailDrawer',()=>({default:({children}:{children:React.ReactNode})=><section role="dialog">{children}</section>}));
const row={execution_id:'exec-1',task_id:'task-1',brand_id:'brand-1',application_id:'app-1',state:'WAITING_FOR_USER',created_at:'2026-12-06T00:00:00Z'};
const brands=[{brand_id:row.brand_id,name:'合成品牌',status:'ACTIVE',access_epoch:1,revision:1}];
const apps=[{application_id:row.application_id,name:'示例应用',module_id:'P1',active:true,actions:['view'],revision:1}];
const page=(state=row.state)=>({source:'core_executions',items:[{...row,state}],next_cursor:null});
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.resetAllMocks();});
it('keeps an open task detail and current rows during same-scope refresh, then shows the returned state',async()=>{
  let finish:(value:unknown)=>void=()=>{};
  vi.mocked(coreRequest).mockResolvedValueOnce(page() as never).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  await act(async()=>{render(<PlatformDispatches brand="brand-1" brands={brands} apps={apps}/>);});
  fireEvent.click(screen.getByRole('button',{name:'查看详情'}));expect(screen.getByText('原任务详情')).toBeTruthy();
  await act(async()=>window.dispatchEvent(new Event(platformTasksChanged)));
  expect(screen.getByText('原任务详情')).toBeTruthy();expect(screen.getByText('等待员工确认')).toBeTruthy();
  await act(async()=>finish(page('EXECUTION_COMPLETED')));
  expect(screen.getByText('执行完成')).toBeTruthy();expect(screen.getByText('原任务详情')).toBeTruthy();
});
it('polls active tasks only while visible and stops after the returned terminal state',async()=>{
  let tick:()=>void=()=>{};const interval=vi.spyOn(window,'setInterval').mockImplementation(handler=>{tick=handler as ()=>void;return 71 as unknown as ReturnType<typeof window.setInterval>;});
  const clear=vi.spyOn(window,'clearInterval');
  vi.mocked(coreRequest).mockResolvedValueOnce(page('RUNNING') as never).mockResolvedValueOnce(page('EXECUTION_COMPLETED') as never);
  await act(async()=>{render(<PlatformDispatches brand="brand-1" brands={brands} apps={apps}/>);});
  expect(interval).toHaveBeenCalledWith(expect.any(Function),5000);
  const hidden=vi.spyOn(document,'hidden','get').mockReturnValue(true);
  await act(async()=>tick());expect(coreRequest).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(false);await act(async()=>tick());
  expect(coreRequest).toHaveBeenCalledTimes(2);expect(screen.getByText('执行完成')).toBeTruthy();expect(clear).toHaveBeenCalledWith(71);
});
it('removes the detail and old state when a refresh is denied',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce(page() as never).mockRejectedValueOnce(new ApiError(403,'PERMISSION_DENIED'));
  await act(async()=>{render(<PlatformDispatches brand="brand-1" brands={brands} apps={apps}/>);});
  fireEvent.click(screen.getByRole('button',{name:'查看详情'}));await act(async()=>window.dispatchEvent(new Event(platformTasksChanged)));
  expect(screen.queryByRole('dialog')).toBeNull();expect(screen.queryByText('task-1')).toBeNull();expect(screen.getByRole('alert')).toBeTruthy();
});

it('打开的详情随列表同步过期，避免继续展示旧的领取入口',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce(page('QUEUED') as never).mockResolvedValueOnce(page('EXPIRED') as never);
  await act(async()=>{render(<PlatformDispatches brand="brand-1" brands={brands} apps={apps}/>);});
  fireEvent.click(screen.getByRole('button',{name:'查看详情'}));
  expect(screen.getByText('原任务详情').getAttribute('data-state')).toBe('QUEUED');
  await act(async()=>window.dispatchEvent(new Event(platformTasksChanged)));
  expect(screen.getByText('原任务详情').getAttribute('data-state')).toBe('EXPIRED');
  expect(screen.queryByText('排队中')).toBeNull();
});

it('目录刷新时先隐藏详情，只有同一任务仍获准查看才恢复',async()=>{
  const initial=page('FAILED');
  const call=vi.mocked(coreRequest);
  let complete:(result:unknown)=>void=()=>{};
  call.mockResolvedValueOnce(initial).mockImplementationOnce(()=>new Promise(resolve=>{complete=resolve;}))
    .mockResolvedValueOnce({...initial,items:[]});
  const view=render(<PlatformDispatches brand="brand-1" brands={brands} apps={apps}/>);
  fireEvent.click(await screen.findByRole('button',{name:'查看失败'}));
  expect(screen.getByText('原任务详情')).toBeTruthy();
  const refresh=()=>view.rerender(<PlatformDispatches brand="brand-1" brands={[...brands]} apps={apps}/>);
  refresh();
  expect(screen.queryByText('原任务详情')).toBeNull();
  await act(async()=>complete(initial));
  expect(screen.getByText('原任务详情')).toBeTruthy();
  refresh();
  await screen.findByText('当前可见范围没有平台派发记录。');
  expect(screen.queryByText('原任务详情')).toBeNull();
});

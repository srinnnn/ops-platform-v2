import React from 'react';
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {ApiError,coreRequest} from '../api/core';
import PlatformDispatches from './PlatformDispatches';
import DispatchSummary from '../admin/DispatchSummary';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
const row={execution_id:'dispatch-A',task_id:'task-A',brand_id:'brand',application_id:'report',state:'FAILED',created_at:'2026-12-02T16:00:00Z'};
it('员工记录可按游标翻页；读取被拒绝时移除上一页',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce({source:'core_executions',items:[row],next_cursor:'next'})
    .mockRejectedValueOnce(new ApiError(403,'PERMISSION_DENIED'));
  render(<PlatformDispatches brand="brand" brands={[]} apps={[]}/>);
  expect(await screen.findByText('task-A · 执行失败')).toBeTruthy();
  fireEvent.click(screen.getByText('下一页'));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('dispatch-A')).toBeNull();
  expect(vi.mocked(coreRequest).mock.calls[1][0]).toContain('brand_id=brand&cursor=next');
});
it('管理员按品牌日期读取，同一任务的不同派发独立计数，应用筛选同步更新总数',async()=>{
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',total:3,items:[
    {...row,count:2},{...row,application_id:'other',count:1}]});
  render(<DispatchSummary brand="brand" brands={[]} range="custom" start="2026-12-03" end="2026-12-03"/>);
  expect(await screen.findByText('3')).toBeTruthy();
  expect(vi.mocked(coreRequest).mock.calls[0][0]).toBe('/admin/platform-task-summary?from=2026-12-03&to=2026-12-03&brand_id=brand');
  fireEvent.change(screen.getByRole('combobox'),{target:{value:'other'}});
  expect(screen.queryByText('3')).toBeNull();
  expect(screen.getAllByText('1').length).toBe(2);
});

it('重新核对权限时隐藏旧记录，撤权后不再显示',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce({source:'core_executions',items:[row],next_cursor:''})
    .mockRejectedValueOnce(new ApiError(403,'PERMISSION_DENIED'));
  const props={brand:'brand',brands:[],apps:[]};
  const view=render(<PlatformDispatches {...props}/>);
  await screen.findByText('task-A · 执行失败');
  view.rerender(<PlatformDispatches {...props} ready={false}/>);
  expect(screen.queryByText('dispatch-A')).toBeNull();
  view.rerender(<PlatformDispatches {...props}/>);
  await screen.findByRole('alert');
  expect(screen.queryByText('dispatch-A')).toBeNull();
});

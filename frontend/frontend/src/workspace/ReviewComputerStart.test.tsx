import React from 'react';
import {afterEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen} from '@testing-library/react';
import {ApiError,coreRequest} from '../api/core';
import ReviewComputerStart from './ReviewComputerStart';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
const request=vi.mocked(coreRequest);
const first={employee_id:'owner',binding_id:'a'.repeat(32),resource_id:'b'.repeat(32),resource_generation:1,
  revoked:false,redeemed:true,device_name:'员工电脑',expires_at:'2099-01-01T00:00:00Z'};
const second={...first,binding_id:'c'.repeat(32),resource_id:'d'.repeat(32),device_name:'备用电脑'};
const confirm=()=>screen.getByRole('button',{name:'确认用这台电脑采集'});
async function open(){
  request.mockResolvedValue({items:[first]});
  await act(async()=>{render(<ReviewComputerStart employee="owner" brand="shop" app="p4-biore-review"
    task="task" execution="execution" scheduled/>)});
  const original=screen.getByText('原环境 · 指定采集电脑');
  expect(original.closest('details')?.open).toBe(false);
  fireEvent.click(original);
}
afterEach(()=>{cleanup();vi.useRealTimers();vi.resetAllMocks()});

it('已有在线电脑时定时和手动刷新均保留选择，原机离线不自动切换',async()=>{
  vi.useFakeTimers();
  await open();
  request.mockResolvedValue({items:[second,first]});
  await act(async()=>{await vi.advanceTimersByTimeAsync(15000)});
  expect(screen.getAllByRole('option')).toHaveLength(3);
  const select=screen.getByRole('combobox') as HTMLSelectElement;
  expect(select.value).toBe(first.binding_id);
  fireEvent.change(select,{target:{value:second.binding_id}});
  await act(async()=>{fireEvent.click(screen.getByText('重新读取在线电脑'))});
  expect(select.value).toBe(second.binding_id);
  request.mockResolvedValue({items:[first]});
  await act(async()=>{await vi.advanceTimersByTimeAsync(15000)});
  expect(select.value).toBe('');
  expect((confirm() as HTMLButtonElement).disabled).toBe(true);
});

it.each([[],[second],[{...first,resource_generation:2}],[{...first,expires_at:'2000-01-01T00:00:00Z'}]].map(items=>({items})))(
  '确认时原电脑失效或授权发生变化不发起执行 %#',async({items})=>{
    await open();
    request.mockResolvedValue({items});
    fireEvent.click(confirm());
    await screen.findByText(/原电脑已离线或授权已变化/);
    expect(request.mock.calls.every(([url])=>url.startsWith('/me/device-bindings'))).toBe(true);
  });

it('定时执行超过登录有效期时提示重新登录或调整时间',async()=>{
  await open();
  request.mockResolvedValueOnce({items:[first]}).mockRejectedValueOnce(new ApiError(409,'REVIEW_START_OUTSIDE_LOGIN'));
  fireEvent.click(confirm());
  await screen.findByText('当前登录授权将在计划执行前失效，请重新登录或调整执行时间。');
  expect(request.mock.calls[2][0]).toBe('/automation/my-review-starts');
});

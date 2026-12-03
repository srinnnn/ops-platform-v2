import React from 'react';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import EmployeeFeedback from './EmployeeFeedback';
import {coreRequest} from '../api/core';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
const entry={id:'01',category:'suggestion',status:'new',reply:'',content:'希望保留筛选条件',created_at:'2026-12-03T08:00:00Z'};

it('员工重试沿用提交编号，提交后读回自己的反馈',async()=>{
  const api=vi.mocked(coreRequest);
  api.mockResolvedValueOnce({items:[]}).mockRejectedValueOnce(new Error('连接中断')).mockResolvedValueOnce(entry).mockResolvedValueOnce({items:[entry]});
  render(<EmployeeFeedback/>);
  await screen.findByText('你还没有提交反馈。');
  fireEvent.change(screen.getByLabelText('反馈类型'),{target:{value:'suggestion'}});
  fireEvent.change(screen.getByLabelText('反馈内容'),{target:{value:entry.content}});
  fireEvent.click(screen.getByRole('button',{name:'提交反馈'}));
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button',{name:'提交反馈'}));
  await screen.findByText(entry.content);
  expect(api.mock.calls[1]).toEqual(api.mock.calls[2]);
  expect(api.mock.calls.map(([path])=>path)).toEqual(Array(4).fill('/me/feedback'));
  expect(screen.queryByText('处理反馈')).toBeNull();
});

it('管理员保存回复后显示处理完成',async()=>{
  const api=vi.mocked(coreRequest);
  api.mockResolvedValueOnce({items:[entry]}).mockResolvedValueOnce({...entry,status:'resolved',reply:'已支持保留筛选'});
  render(<EmployeeFeedback admin/>);
  fireEvent.click(await screen.findByText('处理反馈'));
  fireEvent.change(screen.getByLabelText('处理状态'),{target:{value:'resolved'}});
  fireEvent.change(screen.getByLabelText('给员工的回复'),{target:{value:'已支持保留筛选'}});
  fireEvent.click(screen.getByRole('button',{name:'保存处理结果'}));
  await waitFor(()=>expect(screen.queryByText('处理反馈')).toBeNull());
  expect(api).toHaveBeenCalledWith('/admin/feedback/01',{method:'PATCH',body:{status:'resolved',reply:'已支持保留筛选'}});
  expect(screen.getByText('已处理')).toBeTruthy();
});
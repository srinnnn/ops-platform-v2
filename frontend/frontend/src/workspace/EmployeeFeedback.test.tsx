import React from 'react';
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import EmployeeFeedback from './EmployeeFeedback';
import {ApiError,coreRequest} from '../api/core';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
// jsdom omits the native dialog top layer; real browser tests exercise focus and Escape.
if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () {this.open = true;};
  HTMLDialogElement.prototype.close = function () {this.open = false;};
}
afterEach(()=>{cleanup();vi.resetAllMocks();});
const entry={id:'01',category:'suggestion',status:'new',reply:'',content:'希望保留筛选条件',created_at:'2026-12-03T08:00:00Z'};
const createForm=()=>{
  fireEvent.click(screen.getByRole('button',{name:'提交反馈'}));
  return within(screen.getByRole('dialog',{name:'提交反馈'}));
};
const adminTable=()=>within(screen.getByRole('table',{name:'收到的反馈'}));

it('员工重试沿用提交编号，提交后读回自己的反馈',async()=>{
  const api=vi.mocked(coreRequest);
  api.mockResolvedValueOnce({items:[]}).mockRejectedValueOnce(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'))
    .mockImplementationOnce(async(_,options)=>({...entry,id:(options?.body as {id:string}).id}))
    .mockResolvedValueOnce({items:[entry]});
  render(<EmployeeFeedback/>);
  await screen.findByText('你还没有提交反馈。');
  const form = createForm();
  fireEvent.change(form.getByLabelText('反馈范围'),{target:{value:':workstation'}});
  fireEvent.change(form.getByLabelText('反馈类型'),{target:{value:'suggestion'}});
  fireEvent.change(form.getByLabelText('反馈内容'),{target:{value:entry.content}});
  fireEvent.click(form.getByRole('button',{name:'提交反馈'}));
  expect((await form.findByRole('alert')).textContent).toContain('反馈结果待确认');
  expect((form.getByLabelText('反馈内容') as HTMLTextAreaElement).value).toBe(entry.content);
  expect((form.getByLabelText('反馈内容') as HTMLTextAreaElement).disabled).toBe(true);
  fireEvent.click(form.getByRole('button',{name:'关闭'}));
  const reopened=createForm();
  expect((reopened.getByLabelText('反馈内容') as HTMLTextAreaElement).value).toBe(entry.content);
  fireEvent.click(reopened.getByRole('button',{name:'提交反馈'}));
  await screen.findByText(entry.content);
  expect(screen.getByText('暂无回复')).toBeTruthy();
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
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
  expect(api).toHaveBeenCalledWith('/admin/feedback/01',{method:'PATCH',body:{status:'resolved',reply:'已支持保留筛选'}});
  expect(adminTable().getByText('已处理')).toBeTruthy();
});

it('管理员可先标记处理中而不填写回复',async()=>{
  const api=vi.mocked(coreRequest);
  api.mockResolvedValueOnce({items:[entry]}).mockResolvedValueOnce({...entry,status:'reviewing'});
  render(<EmployeeFeedback admin/>);
  fireEvent.click(await screen.findByText('处理反馈'));
  fireEvent.click(screen.getByRole('button',{name:'保存处理结果'}));
  await adminTable().findByText('处理中');
  expect(api).toHaveBeenCalledWith('/admin/feedback/01',{method:'PATCH',body:{status:'reviewing',reply:''}});
});

it('管理员可不填写回复直接标记已处理',async()=>{
  const api=vi.mocked(coreRequest);
  api.mockResolvedValueOnce({items:[entry]}).mockResolvedValueOnce({...entry,status:'resolved'});
  render(<EmployeeFeedback admin/>);
  fireEvent.click(await screen.findByText('处理反馈'));
  fireEvent.change(screen.getByLabelText('处理状态'),{target:{value:'resolved'}});
  fireEvent.click(screen.getByRole('button',{name:'保存处理结果'}));
  await adminTable().findByText('已处理');
  expect(api).toHaveBeenCalledWith('/admin/feedback/01',{method:'PATCH',body:{status:'resolved',reply:''}});
});

it('管理员分页携带状态筛选，处理后重新读取筛选结果',async()=>{
  const api=vi.mocked(coreRequest);
  api.mockResolvedValueOnce({items:[], next_cursor:null})
    .mockResolvedValueOnce({items:[entry], next_cursor:'next'})
    .mockResolvedValueOnce({items:[], next_cursor:null})
    .mockResolvedValueOnce({...entry,status:'resolved'})
    .mockResolvedValueOnce({items:[], next_cursor:null});
  render(<EmployeeFeedback admin/>);
  await screen.findByText('暂未收到员工反馈。');
  fireEvent.change(screen.getByLabelText('反馈状态'),{target:{value:'new'}});
  fireEvent.click(await screen.findByRole('button',{name:'加载更多反馈'}));
  await waitFor(()=>expect(screen.queryByRole('button',{name:'加载更多反馈'})).toBeNull());
  fireEvent.click(screen.getByText('处理反馈'));
  fireEvent.change(screen.getByLabelText('处理状态'),{target:{value:'resolved'}});
  fireEvent.click(screen.getByRole('button',{name:'保存处理结果'}));
  expect(await screen.findByText('没有符合当前状态的反馈。')).toBeTruthy();
  expect(api.mock.calls.map(([path])=>path)).toEqual([
    '/admin/feedback', '/admin/feedback?status=new', '/admin/feedback?status=new&cursor=next',
    '/admin/feedback/01', '/admin/feedback?status=new',
  ]);
});

it('授权收回后的反馈仅有状态仍可安全显示',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce({items:[{...entry,id:'redacted',reply:'已收回的答复',status:'resolved',scope_redacted:true}]});
  render(<EmployeeFeedback/>);
  expect(await screen.findByText('已处理')).toBeTruthy();
  expect(screen.getByText('原范围已不可用')).toBeTruthy();
  expect(screen.queryByText(entry.content)).toBeNull();
  expect(screen.queryByText('已收回的答复')).toBeNull();
  expect(screen.queryByRole('button',{name:'查看详情'})).toBeNull();
});

it('其他管理员处理分页末尾的反馈后，按同一状态重新读取并能继续翻页',async()=>{
  const api=vi.mocked(coreRequest);
  const refreshed={...entry,id:'02',content:'重新读取后的反馈'};
  const tail={...entry,id:'03',content:'原下一页的反馈'};
  api.mockResolvedValueOnce({items:[],next_cursor:''})
    .mockResolvedValueOnce({items:[entry],next_cursor:'old-cursor'})
    .mockRejectedValueOnce(new ApiError(422,'VALIDATION_ERROR'))
    .mockResolvedValueOnce({items:[refreshed],next_cursor:'new-cursor'})
    .mockResolvedValueOnce({items:[tail],next_cursor:''});
  render(<EmployeeFeedback admin/>);
  await screen.findByText('暂未收到员工反馈。');
  fireEvent.change(screen.getByLabelText('反馈状态'),{target:{value:'new'}});
  fireEvent.click(await screen.findByRole('button',{name:'加载更多反馈'}));
  await screen.findByText(refreshed.content);
  expect(screen.queryByText(entry.content)).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'加载更多反馈'}));
  await screen.findByText(tail.content);
  expect(api.mock.calls.map(([path])=>path)).toEqual([
    '/admin/feedback','/admin/feedback?status=new','/admin/feedback?status=new&cursor=old-cursor',
    '/admin/feedback?status=new','/admin/feedback?status=new&cursor=new-cursor',
  ]);
});

it('员工可不选择应用而提交品牌通用反馈',async()=>{
  const api=vi.mocked(coreRequest);
  api.mockImplementation(async(_path,opts)=>opts?.method==='POST'?{...entry,id:(opts.body as {id:string}).id}:{items:[]});
  render(<EmployeeFeedback brands={[{brand_id:'a',name:'品牌 A',status:'ACTIVE',access_epoch:1,revision:1}]} currentBrandId="a"/>);
  const form = createForm();
  fireEvent.change(form.getByLabelText('反馈内容'),{target:{value:entry.content}});
  fireEvent.click(form.getByRole('button',{name:'提交反馈'}));
  await waitFor(()=>expect(api.mock.calls.some(([,opts])=>opts?.method==='POST')).toBe(true));
  const body=api.mock.calls.find(([,opts])=>opts?.method==='POST')?.[1]?.body;
  expect(body).toMatchObject({brand_id:'a',content:entry.content});
  expect(body).not.toHaveProperty('application_id');
});

it('员工只能选择该品牌有查看权限的应用，换品牌后须重新选择',async()=>{
  const brands = ['a','b'].map(id=>({brand_id:id,name:id,status:'ACTIVE',access_epoch:1,revision:1}));
  const api=vi.mocked(coreRequest);
  const scoped={...entry,brand_id:'b',application_id:'daily',brand_name:'品牌 B',application_name:'日报'};
  let submitted=false;
  api.mockImplementation(async(path,opts)=>{
    if(path.startsWith('/me/feedback/applications?')){
      const id=new URL(path,'http://localhost').searchParams.get('brand_id');
      return {items:[{application_id:'daily',name:id+' 日报'}]};
    }
    if(opts?.method==='POST'){submitted=true;return {...scoped,id:(opts.body as {id:string}).id};}
    return {items:submitted?[scoped]:[]};
  });
  render(<EmployeeFeedback brands={brands} currentBrandId="a"/>);
  const form = createForm();
  await screen.findByRole('option',{name:'a 日报'});
  expect(screen.queryByText('不可见应用')).toBeNull();
  fireEvent.change(screen.getByLabelText('涉及应用'),{target:{value:'daily'}});
  fireEvent.change(screen.getByLabelText('反馈内容'),{target:{value:entry.content}});
  fireEvent.change(screen.getByLabelText('反馈范围'),{target:{value:'b'}});
  await screen.findByRole('option',{name:'b 日报'});
  expect((form.getByRole('button',{name:'提交反馈'}) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.change(screen.getByLabelText('涉及应用'),{target:{value:'daily'}});
  fireEvent.click(form.getByRole('button',{name:'提交反馈'}));
  fireEvent.click(await screen.findByRole('button',{name:'查看详情'}));
  await screen.findByText('品牌 B · 日报');
  expect(api.mock.calls.find(([,opts])=>opts?.method==='POST')?.[1]?.body).toMatchObject({brand_id:'b',application_id:'daily'});
});

it('员工查看完整正文和回复，关闭后焦点返回原操作',async()=>{
  const reply='已支持保留筛选\n请重新进入页面。';
  vi.mocked(coreRequest).mockResolvedValueOnce({items:[{...entry,reply,status:'resolved'}]});
  render(<EmployeeFeedback/>);
  const button=await screen.findByRole('button',{name:'查看详情'});
  fireEvent.click(button);
  const dialog=screen.getByRole('dialog',{name:'反馈详情'});
  expect(dialog.hasAttribute('data-drawer')).toBe(false);
  expect(within(dialog).getByText(entry.content)).toBeTruthy();
  expect(within(dialog).getByText('管理员回复：已支持保留筛选 请重新进入页面。')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button',{name:'关闭'}));
  expect(document.activeElement).toBe(button);
});

it('关闭员工草稿前可继续编辑，明确放弃后才清除',async()=>{
  vi.mocked(coreRequest).mockResolvedValue({items:[]});
  render(<EmployeeFeedback/>);
  const form=createForm();
  fireEvent.change(form.getByLabelText('反馈范围'),{target:{value:':workstation'}});
  const input=form.getByLabelText('反馈内容') as HTMLTextAreaElement;
  expect(document.activeElement).toBe(input);
  const nativeFocus=input.focus.bind(input);
  vi.spyOn(input,'focus').mockImplementation(()=>{if (!input.closest('[inert]')) nativeFocus();});
  fireEvent.change(input,{target:{value:'还未发送的反馈'}});
  fireEvent.click(form.getByRole('button',{name:'关闭'}));
  fireEvent.click(form.getByRole('button',{name:'继续编辑'}));
  expect(input.value).toBe('还未发送的反馈');
  expect(document.activeElement).toBe(input);
  fireEvent.click(form.getByRole('button',{name:'关闭'}));
  fireEvent.click(form.getByRole('button',{name:'放弃修改'}));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect((createForm().getByLabelText('反馈内容') as HTMLTextAreaElement).value).toBe('');
});

it('管理员侧抽屉断线后可关闭并继续核对同一答复，不会自动重试',async()=>{
  const api=vi.mocked(coreRequest);
  api.mockResolvedValueOnce({items:[entry]}).mockRejectedValueOnce(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'))
    .mockResolvedValueOnce({...entry,status:'resolved',reply:'已支持保留筛选'});
  render(<EmployeeFeedback admin/>);
  fireEvent.click(await screen.findByRole('button',{name:'处理反馈'}));
  const drawer=screen.getByRole('dialog',{name:'处理反馈'});
  expect(drawer.hasAttribute('data-drawer')).toBe(true);
  const form=within(drawer);
  fireEvent.change(form.getByLabelText('处理状态'),{target:{value:'resolved'}});
  fireEvent.change(form.getByLabelText('给员工的回复'),{target:{value:'已支持保留筛选'}});
  fireEvent.click(form.getByRole('button',{name:'保存处理结果'}));
  expect((await form.findByRole('alert')).textContent).toContain('处理结果待确认');
  expect(api).toHaveBeenCalledTimes(2);
  expect(adminTable().queryByText('已处理')).toBeNull();
  fireEvent.click(form.getByRole('button',{name:'关闭'}));
  fireEvent.click(screen.getByRole('button',{name:'处理反馈'}));
  const reopened=within(screen.getByRole('dialog',{name:'处理反馈'}));
  const reply=reopened.getByLabelText('给员工的回复') as HTMLTextAreaElement;
  expect(reply.value).toBe('已支持保留筛选');
  expect(reply.disabled).toBe(true);
  fireEvent.click(reopened.getByRole('button',{name:'保存处理结果'}));
  await adminTable().findByText('已处理');
  expect(api.mock.calls[1]).toEqual(api.mock.calls[2]);
});

it('管理员保存时撤权就关闭抽屉并清理已读取的反馈',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce({items:[entry]}).mockRejectedValueOnce(new ApiError(403,'PERMISSION_DENIED','feedback-sample'));
  render(<EmployeeFeedback admin/>);
  fireEvent.click(await screen.findByRole('button',{name:'处理反馈'}));
  fireEvent.click(screen.getByRole('button',{name:'保存处理结果'}));
  expect((await screen.findByRole('alert')).textContent).toContain('feedback-sample');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText(entry.content)).toBeNull();
  expect(screen.queryByText('处理结果已保存。')).toBeNull();
});

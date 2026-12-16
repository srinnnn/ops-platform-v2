import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {ApiError,coreRequest} from '../api/core';
import ReviewRecovery from './ReviewRecovery';

vi.mock('../api/core',async load=>({...await load<typeof import('../api/core')>(),coreRequest:vi.fn()}));
const task={brand_id:'brand',application_id:'p4-anf-hco-review',task_id:'task',execution_id:'execution',shop_id:'shop',state:'FAILED'};
const held={...task,revision:7,store_held:true,device_status:'QUARANTINED',device_suffix:'238589',closure_received:false,
  last_heartbeat_at:'2026-12-16T01:00:00Z',can_unlock:false,can_cancel:false,recovery_mode:'NONE'};
const ready={...held,revision:8,store_held:false,closure_received:true,recovery_mode:'MANUAL',device_status:'READY'};
const post='/automation/review-recovery/execution';
const get=post+'?brand_id=brand';
const request=vi.mocked(coreRequest);
const writes=()=>request.mock.calls.filter(([,opts])=>opts?.method==='POST');
function click(name:string){fireEvent.click(screen.getByRole('button',{name}));}
function expand(){
  const view=render(<ReviewRecovery task={task}/>);
  expect(request).not.toHaveBeenCalled();
  click('核实店铺和电脑状态');
  return view;
}
afterEach(()=>{cleanup();vi.resetAllMocks();});

it('未证停止不开放解锁，重新核实只读，区分店铺释放和电脑恢复',async()=>{
  request.mockResolvedValueOnce(held).mockResolvedValue({...ready,recovery_mode:'AUTO',device_status:'OFFLINE'});
  expand();
  await screen.findByText(/仅凭超时不能解锁/);
  expect(screen.queryByText('强制解锁')).toBeNull();
  click('重新核实');
  await screen.findByText('系统自动收尾');
  expect(screen.getByText(/本任务未占用/)).toBeTruthy();
  expect(screen.getByText(/已离线/)).toBeTruthy();
  expect(request.mock.calls.map(([url])=>url)).toEqual([get,get]);
  expect(writes()).toHaveLength(0);
});

it.each([{execution_id:'other'},{task_id:'other'},{brand_id:'other'},{application_id:'other'},{shop_id:'other'},
  {revision:0},{can_unlock:'true'},{device_status:'RAW'}])('拒绝错单和无效回执 %j',async change=>{
  request.mockResolvedValue({...held,can_unlock:true,...change});
  expand();
  await screen.findByRole('alert');
  expect(screen.queryByText('强制解锁')).toBeNull();
  expect(writes()).toHaveLength(0);
});

it('有权强制解锁时列明旧执行范围及影响，二次确认后只发送一次并读回',async()=>{
  request.mockResolvedValueOnce({...held,can_unlock:true}).mockResolvedValueOnce({}).mockResolvedValue(ready);
  expand();
  fireEvent.click(await screen.findByText('强制解锁'));
  const confirm=screen.getByRole('group',{name:'确认强制解锁'});
  for(const text of ['品牌','task','shop','238589','无法撤回'])expect(confirm.textContent).toContain(text);
  click('暂不处理');
  expect(writes()).toHaveLength(0);
  click('强制解锁');
  const button=screen.getByText('确认强制解锁');
  fireEvent.click(button);fireEvent.click(button);
  await screen.findByText('人工处理');
  expect(screen.getByText(/可接单/)).toBeTruthy();
  expect(request.mock.calls.map(([path])=>path)).toEqual([get,post,get]);
  expect(writes()[0][1]?.body).toEqual({task_id:'task',brand_id:'brand',expected_revision:7,idempotency_key:expect.any(String),action:'UNLOCK'});
});

it('排队中按授权取消，读回取消状态',async()=>{
  const waiting={...held,state:'QUEUED',store_held:false,can_cancel:true,device_suffix:''};
  request.mockResolvedValueOnce(waiting).mockResolvedValueOnce({}).mockResolvedValue({...waiting,can_cancel:false,state:'CANCELLED',revision:8});
  render(<ReviewRecovery task={{...task,state:'QUEUED'}}/>);
  click('核实店铺和电脑状态');
  fireEvent.click(await screen.findByText('取消任务'));
  click('确认取消任务');
  await screen.findByText('已取消');
  expect(writes()[0][1]?.body).toMatchObject({action:'CANCEL',expected_revision:7});
});

it('写入回执丢失且读回仍未确认时，仅允许核实原任务，不重试写入',async()=>{
  request.mockResolvedValueOnce({...held,can_unlock:true}).mockRejectedValueOnce(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'))
    .mockResolvedValueOnce({...held,can_unlock:true}).mockResolvedValue(ready);
  expand();
  fireEvent.click(await screen.findByText('强制解锁'));
  click('确认强制解锁');
  await screen.findByText(/操作结果待确认/);
  expect(screen.queryByText('强制解锁')).toBeNull();
  click('重新核实');
  await screen.findByText('人工处理');
  expect(writes()).toHaveLength(1);
});

it.each(['COMPLETED','EXECUTION_COMPLETED'])('已完成仍占店时只允许核实，不允许再次写入 %s',async state=>{
  request.mockResolvedValue({...held,state,can_unlock:true});
  render(<ReviewRecovery task={{...task,state}} storeHeld/>);
  click('核实店铺和电脑状态');
  await screen.findByText(/本任务占用中/);
  expect(screen.queryByText('强制解锁')).toBeNull();
  expect(screen.queryByText('取消任务')).toBeNull();
  expect(writes()).toHaveLength(0);
});
it('切换任务后原确认不可提交，正常完成和未排队的计划不显示',async()=>{
  request.mockResolvedValue({...held,can_unlock:true});
  const view=expand();
  fireEvent.click(await screen.findByText('强制解锁'));
  view.rerender(<ReviewRecovery task={{...task,execution_id:'new'}}/>);
  await waitFor(()=>expect(screen.queryByText('确认强制解锁')).toBeNull());
  for(const state of ['COMPLETED','SCHEDULED']){
    view.rerender(<ReviewRecovery task={{...task,state}}/>);
    expect(screen.queryByText('核实店铺和电脑状态')).toBeNull();
  }
  expect(writes()).toHaveLength(0);
});

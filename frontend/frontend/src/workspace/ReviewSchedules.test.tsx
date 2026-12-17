import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import ReviewScheduleCancellation,{ScheduledReviewDetails} from './ReviewSchedules';
import {bioreBrand} from '../api/p4';
import {coreRequest} from '../api/core';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
const request=vi.mocked(coreRequest);
afterEach(()=>{cleanup();vi.resetAllMocks();});
const scheduled_for='2035-01-01T00:00:00Z';
const row={task_id:'t1',execution_id:'e1',brand_id:bioreBrand,application_id:'p4-biore-review',
  state:'SCHEDULED',created_at:'2034-01-01T00:00:00Z',scheduled_for};
const plan={...row,due_at:'2035-01-01T08:00:00+08:00',schedule_id:'s1',status:'SCHEDULED'};
const posts=()=>request.mock.calls.filter(([,options])=>options?.method==='POST');
it('只在展开原计划时读本人提醒，区分结果通知、已停止和接收人未知',async()=>{
  const notification={trigger:'REMINDER:00',status:'ADVANCE_PENDING',recipient_name:'合成接收人',revision:1,updated_at:row.created_at};
  request.mockResolvedValue({items:[notification,{...notification,trigger:'RESULT:01',recipient_name:'仅结果'},
    {...notification,trigger:'REMINDER:02',status:'SUPPRESSED',recipient_name:'已停止'},
    {...notification,trigger:'REMINDER:03',recipient_name:''}].map((item,i)=>({...item,notification_id:String(i).repeat(32)}))});
  render(<details><summary>原计划</summary><ScheduledReviewDetails row={{...row,execution_device:'browser'}}/></details>);
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('原计划'));
  expect(await screen.findByText('合成接收人、接收人待核实')).toBeTruthy();
  expect(screen.getByText('浏览器插件')).toBeTruthy();
  expect(request).toHaveBeenCalledWith('/me/executions/e1/notifications/history',expect.anything());
  expect(posts()).toHaveLength(0);
});
it('无法读取提醒记录时不显示未订阅，也不猜设备',async()=>{
  request.mockRejectedValueOnce(Error('offline'));
  render(<details open><summary>原计划</summary><ScheduledReviewDetails row={row}/></details>);
  await screen.findByText(/暂时无法核对，请重新展开计划/);
  expect(screen.getByText('待核实')).toBeTruthy();
});
function confirm(){
  fireEvent.click(screen.getByText('取消复查计划'));
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('确认取消'));
}
it.each([false,true])('核对原计划后仅发一次并读回取消状态，回执丢失 %s',async lost=>{
  request.mockResolvedValueOnce({items:[plan]});
  if(lost)request.mockRejectedValueOnce(Error('offline'));
  else request.mockResolvedValueOnce({...plan,status:'CANCELLED'});
  request.mockResolvedValueOnce({items:[{...plan,status:'CANCELLED'}]});
  render(<ReviewScheduleCancellation row={row}/>);
  expect(screen.queryByRole('link')).toBeNull();
  confirm();
  await screen.findByText(/已取消/);
  expect(posts().map(([url])=>url)).toEqual(['/automation/my-review-schedules/s1/cancellations']);
  expect(request).toHaveBeenCalledTimes(3);
  expect(screen.queryByText('取消复查计划')).toBeNull();
});
it.each([[{...plan,brand_id:'other'}],[{...plan,task_id:'other'}],[{...plan,application_id:'other'}],
  [{...plan,due_at:row.created_at}],[{...plan,execution_id:'other'}],[{...plan,status:'DISPATCHED'}],[{...plan,schedule_id:'bad/path'}]])
  ('对象、时间或状态不符时不发取消指令 %o',async item=>{
    request.mockResolvedValue({items:[item]});
    render(<ReviewScheduleCancellation row={row}/>);
    confirm();
    await screen.findByRole('status');
    expect(posts()).toHaveLength(0);
  });
it.each(['offline','duplicate'])('取消前读取异常 %s，恢复后需本人再次确认才发送',async error=>{
  if(error==='offline')request.mockRejectedValueOnce(Error('offline'));
  else request.mockResolvedValueOnce({items:[plan,plan]});
  request.mockResolvedValueOnce({items:[plan]}).mockResolvedValueOnce({items:[plan]})
    .mockResolvedValueOnce({}).mockResolvedValueOnce({items:[{...plan,status:'CANCELLED'}]});
  render(<ReviewScheduleCancellation row={row}/>);
  confirm();
  await screen.findByText(/尚未提交取消/);
  fireEvent.click(await screen.findByRole('button',{name:'核对原计划'}));
  const again=await screen.findByRole('button',{name:'确认取消'});
  expect(posts()).toHaveLength(0);
  fireEvent.click(again);
  await screen.findByText(/已取消/);
  expect(posts()).toHaveLength(1);
});
it('已发出但结果不明时只能查原记录，不重发',async()=>{
  request.mockResolvedValueOnce({items:[plan]}).mockRejectedValueOnce(Error('offline'))
    .mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce({items:[plan]});
  render(<ReviewScheduleCancellation row={row}/>);
  confirm();
  fireEvent.click(await screen.findByRole('button',{name:'核对原计划'}));
  await screen.findByText(/取消结果待核实/);
  expect(posts()).toHaveLength(1);
  expect(request).toHaveBeenCalledTimes(4);
  expect(screen.queryByText('确认取消')).toBeNull();
});

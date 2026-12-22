import {MemoryRouter} from 'react-router-dom';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {coreRequest} from '../api/core';
import {listOperations,openOperations} from '../api/operations';
import {reviewRequest} from './reviewEnrollment';
import {reviewSettingsConfirmed} from './reviewTaskSubmission';
import EmployeeTaskDetail from './EmployeeTaskDetail';
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'owner',revision:1}})}));
vi.mock('../api/core',async load=>({...await load<typeof import('../api/core')>(),coreRequest:vi.fn()}));
vi.mock('../api/operations',async load=>({...await load<typeof import('../api/operations')>(),listOperations:vi.fn(),openOperations:vi.fn()}));
vi.mock('./reviewEnrollment',async load=>({...await load<typeof import('./reviewEnrollment')>(),reviewRequest:vi.fn()}));
const scope={employee_id:'owner',brand_id:'842552234f8c9496f6c55ba2359ae221',application_id:'p4-rapido-review',shop_id:'test-shop'};
const task={...scope,tool:'rapido',operation:'price',task_id:'a'.repeat(32),execution_id:'original-execution',standard_sha256:'b'.repeat(64),state:'QUEUED',created_at:'2026-12-15'};
const app={application_id:scope.application_id,module_id:'P4',name:'调价和促销',actions:['view','execute','file.upload'],active:true,revision:1};
const name={execution_id:task.execution_id,revision:1,display_name:'合成复核'};
const notice={notification_id:'c'.repeat(32),execution_id:task.execution_id,revision:3,enabled:true,status:'ACCEPTED',trigger:'REMINDER',event_revision:0,
  immediate:true,remind_at:'2026-12-15T10:00:00Z',recipient_id:'00000000-0000-4000-8000-000000000001'};
const named={state:'COMMITTED',acknowledgement_state:'ACKNOWLEDGED',acknowledgement_mode:'OBJECT_VERIFIED',operation_type:'execution.display-name.update',
  result_ref:{...scope,type:'execution-display-name',module_id:'P4',id:task.execution_id,revision:1}};
const sent={...named,operation_type:'task-notification.create',result_ref:{...named.result_ref,type:'task-notification',id:notice.notification_id,execution_id:task.execution_id}};
function details(row=task){return <EmployeeTaskDetail row={row} apps={[app]} brands={[]}/>;}
function setup(row=notice,receipt=sent){
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path.endsWith('/display-name'))return name;
    if(path.endsWith('/notifications'))return row;
    if(path.includes('/automation/my-review-resources?'))return {portable_review_available:true};
    throw Error('非预期请求');
  });
  vi.mocked(listOperations).mockResolvedValue({items:[named,receipt],next_cursor:null} as never);
}
const verify=()=>reviewSettingsConfirmed(scope,task,new AbortController().signal);
beforeEach(()=>{
  localStorage.clear();vi.mocked(reviewRequest).mockResolvedValue(task);
  vi.mocked(openOperations).mockResolvedValue([]);setup();
});
afterEach(()=>{cleanup();vi.resetAllMocks();});
it('Rapido 排队原单的提醒已被接收（创建版本 1、投递版本 3），详情显示原任务采集入口，全程只读',async()=>{
  render(details());
  expect((await screen.findByRole('link',{name:'打开员工客户端采集'})).getAttribute('href')).toContain('task_id='+task.task_id);
  expect(screen.getByText(/等待员工客户端采集/)).toBeTruthy();
  expect(vi.mocked(reviewRequest).mock.calls.every(([url,,body,,method])=>url==='tasks/'+task.task_id&&!body&&!method)).toBe(true);
  expect(vi.mocked(coreRequest).mock.calls.every(([,params])=>!params?.method)).toBe(true);
});
it.each([['PENDING',1],['CLAIMED',2],['ACCEPTED',3],['CLAIMED',4],['ACCEPTED',5],['SUPPRESSED',1]] as const)('发送流转 %s 版本 %d 保留已确认的创建回执',async(status,revision)=>{
  setup({...notice,status,revision});expect(await verify()).toBe(true);
});
it.each([{enabled:false},{status:'UNKNOWN'},{status:'CANCELLED'},{revision:2},{execution_id:'other'},{notification_id:'d'.repeat(32)}])('不凭旧回执放行异常或不符提醒 %j',async change=>{
  setup({...notice,...change});expect(await verify().catch(()=>false)).toBe(false);
});
it.each([{id:'other'},{type:'other'},{execution_id:'other'},{module_id:'P1'},{employee_id:'other'},{brand_id:'other'},{application_id:'other'},{revision:2}])('回执对象不符 %j',async change=>{
  setup(notice,{...sent,result_ref:{...sent.result_ref,...change}});expect(await verify()).toBe(false);
});
it.each([{state:'UNKNOWN'},{acknowledgement_mode:'OUTCOME_ACKNOWLEDGED'},{state:'NOT_APPLIED'},{acknowledgement_state:'UNACKNOWLEDGED'},{operation_type:'task-notification.cancel'}])('回执未核实或操作不符 %j',async change=>{
  setup(notice,{...sent,...change});expect(await verify()).toBe(false);
});
it('取消只认当前取消回执，不能借用创建回执',async()=>{
  const cancelled={...notice,status:'CANCELLED',enabled:false,revision:2};
  setup(cancelled);expect(await verify()).toBe(false);
  setup(cancelled,{...sent,operation_type:'task-notification.cancel',result_ref:{...sent.result_ref,revision:2}});expect(await verify()).toBe(true);
});
it('已有操作占用时只能重新读取原任务，待核实后才显示入口',async()=>{
  vi.mocked(openOperations).mockResolvedValueOnce([{state:'UNKNOWN'}] as never);
  render(details());await screen.findByText(/任务设置或操作结果尚未确认/);
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'重新核实原任务'}));
  await screen.findByRole('link',{name:'打开员工客户端采集'});
});
it.each(['SCHEDULED','CLAIMED','RUNNING','UNKNOWN','OUTCOME_UNKNOWN','CANCELLED','EXPIRED','FAILED'])('非排队状态 %s 不开启采集',async state=>{
  const updated={...task,state};vi.mocked(reviewRequest).mockResolvedValue(updated);
  render(<MemoryRouter>{details(updated)}</MemoryRouter>);
  if(state==='EXPIRED'){
    await screen.findByText(/未在截止时间前领取/);
    expect(screen.queryByRole('link',{name:'打开员工客户端采集'})).toBeNull();
    expect(reviewRequest).not.toHaveBeenCalled();
    expect(coreRequest).not.toHaveBeenCalled();
    return;
  }
  await screen.findByText('任务 aaaaaaaa');
  await waitFor(()=>expect(screen.queryByText('待核对')).toBeNull());
  expect(screen.queryByRole('link')).toBeNull();
  expect(vi.mocked(coreRequest).mock.calls.some(([url])=>url.includes('/automation/'))).toBe(false);
});
it.each([
  ['b3fcfcc319ba669fae2a92780cc62601','p4-bape-price-verification'],
  ['44fb5b8cf9f4700a8ca57bd06605377e','p4-columbia-review'],
])('同一验证也覆盖 %s / %s，已确认提醒不会阻断原单',async(brand_id,application_id)=>{
  const current={...scope,brand_id,application_id};
  const items=[named,sent].map(row=>({...row,result_ref:{...row.result_ref,...current}}));
  vi.mocked(listOperations).mockResolvedValue({items,next_cursor:null} as never);
  expect(await reviewSettingsConfirmed(current,{...task,...current},new AbortController().signal)).toBe(true);
});
it('资源不可用或无法读取时保留原因和只读核实入口',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce(name).mockResolvedValueOnce(notice).mockResolvedValueOnce({portable_review_available:false});
  render(details());await screen.findByText(/当前暂时无法使用员工客户端采集/);
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'重新核实原任务'}));
  await screen.findByRole('link',{name:'打开员工客户端采集'});
});
it('重新核实发现已经领取时同步更新详情并撤下入口',async()=>{
  render(details());await screen.findByRole('link',{name:'打开员工客户端采集'});
  vi.mocked(reviewRequest).mockResolvedValue({...task,state:'CLAIMED'});
  fireEvent.click(screen.getByRole('button',{name:'重新核实原任务'}));
  await screen.findByText(/员工客户端已领取/);
  expect(screen.queryByRole('link')).toBeNull();
});
it('已保存的提醒接收人变化不放行',async()=>{
  const store='ops-three-brand-review:'+JSON.stringify(Object.values(scope))+':completed:'+task.task_id;
  const saved={scope,task_id:task.task_id,execution_id:task.execution_id,key:'original',input:'a'.repeat(64),name,
    attempted:true,due:null,notification:{operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID(),
      preference:{enabled:true,kind:'person',recipient_id:notice.recipient_id}}};
  localStorage.setItem(store,JSON.stringify(saved));expect(await verify()).toBe(true);
  setup({...notice,recipient_id:'00000000-0000-4000-8000-000000000002'});
  expect(await verify()).toBe(false);
});

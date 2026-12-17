import {MemoryRouter} from 'react-router-dom';
import React from 'react';
import {cleanup,render,screen} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import EmployeeTaskDetail from './EmployeeTaskDetail';
import {reviewRequest} from './reviewEnrollment';
import {reviewSettingsConfirmed} from './reviewTaskSubmission';
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'owner',revision:1}})}));
vi.mock('./reviewEnrollment',async original=>({...await original<typeof import('./reviewEnrollment')>(),reviewRequest:vi.fn()}));
vi.mock('./reviewTaskSubmission',async original=>({...await original<typeof import('./reviewTaskSubmission')>(),reviewSettingsConfirmed:vi.fn()}));
const child=vi.hoisted(()=>vi.fn());
vi.mock('./EnrolledReview',()=>({default:(props:unknown)=>{child(props);return <section aria-label="原三品牌结果"/>;}}));
vi.mock('./PilotReview',()=>({default:(props:unknown)=>{child(props);return <section aria-label="原三品牌结果"/>;}}));
const row={brand_id:'44fb5b8cf9f4700a8ca57bd06605377e',application_id:'p4-columbia-review',task_id:'a'.repeat(32),execution_id:'original-eid',state:'EXECUTION_COMPLETED',created_at:'2026-12-10'};
const app={application_id:row.application_id,module_id:'P4',active:true,revision:1,actions:['view','execute','file.upload'],name:'Columbia'};
const task={...row,employee_id:'owner',shop_id:'synthetic-shop',standard_sha256:'b'.repeat(64),state:'COMPLETED'};
beforeEach(()=>{localStorage.clear();vi.mocked(reviewRequest).mockResolvedValue(task);vi.mocked(reviewSettingsConfirmed).mockResolvedValue(true);});
afterEach(()=>{cleanup();vi.resetAllMocks();});
it.each([
  ['842552234f8c9496f6c55ba2359ae221','p4-rapido-review'],
  ['b3fcfcc319ba669fae2a92780cc62601','p4-bape-price-verification'],
  [row.brand_id,row.application_id],
])('原计划被系统阻止，品牌详情保留执行编号且不误报本人取消 %s', (brand_id,application_id)=>{
  const blocked={...row,brand_id,application_id,state:'CANCELLED',schedule_status:'BLOCKED' as const};
  render(<EmployeeTaskDetail row={blocked} brands={[]} apps={[{...app,application_id}]}/>);
  expect(screen.getByText(/计划未派发/)).toBeTruthy();
  expect(screen.getByText(row.execution_id)).toBeTruthy();
  expect(screen.queryByText(/已取消/)).toBeNull();
  expect(reviewRequest).not.toHaveBeenCalled();
  expect(child).not.toHaveBeenCalled();
});
it('无查看权限不展示未派发计划内容',()=>{
  render(<EmployeeTaskDetail row={{...row,state:'CANCELLED',schedule_status:'BLOCKED'}} brands={[]} apps={[]}/>);
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.queryByText(row.execution_id)).toBeNull();
  expect(reviewRequest).not.toHaveBeenCalled();
});
it('员工本人取消仍读取原品牌任务',async()=>{
  vi.mocked(reviewRequest).mockResolvedValue({...task,state:'CANCELLED'});
  render(<EmployeeTaskDetail row={{...row,state:'CANCELLED'}} brands={[]} apps={[app]}/>);
  await screen.findByRole('region',{name:'原三品牌结果'});
  expect(screen.queryByText(/计划未派发/)).toBeNull();
});
it('原任务抽屉按真实execution打开既有三品牌结果组件',async()=>{
  render(<EmployeeTaskDetail row={row} brands={[]} apps={[app]}/>);
  await screen.findByRole('region',{name:'原三品牌结果'});
  expect(child.mock.calls.at(-1)![0]).toMatchObject({openTask:row.task_id,expectedExecution:row.execution_id,employee:'owner'});
});
it.each([{employee_id:'other'},{brand_id:'other'},{execution_id:'other'}])('错员工/品牌/执行不能展示其他任务：%j',async wrong=>{
  vi.mocked(reviewRequest).mockResolvedValue({...task,...wrong});render(<EmployeeTaskDetail row={row} brands={[]} apps={[app]}/>);
  await screen.findByRole('alert');expect(child).not.toHaveBeenCalled();
});
it('未确认任务设置可读结果但不给采集执行能力',async()=>{
  vi.mocked(reviewSettingsConfirmed).mockResolvedValue(false);render(<EmployeeTaskDetail row={row} brands={[]} apps={[app]}/>);
  await screen.findByRole('region',{name:'原三品牌结果'});
  expect(child.mock.calls.at(-1)![0].actions).not.toContain('execute');
});

it.each([true,false])('过期任务只提供有权限的新建入口，不继续旧任务，写权限 %s',canWrite=>{
  render(<MemoryRouter><EmployeeTaskDetail row={{...row,state:'EXPIRED'}} brands={[]}
    apps={[canWrite?app:{...app,actions:['view']}]}/></MemoryRouter>);
  screen.getByText(/未在截止时间前领取/);
  const link=screen.queryByRole('link',{name:'沿用品牌和应用新建任务'});
  if(canWrite)expect(link?.getAttribute('href')).toBe('/workspace/create?brand_id='+row.brand_id+'&module=P4&application_id='+row.application_id);
  else expect(link).toBeNull();
  expect(reviewRequest).not.toHaveBeenCalled();
  expect(child).not.toHaveBeenCalled();
});

it.each(['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef'])('AF/HCO 过期任务不再启动原执行 %s',brand_id=>{
  const application_id='p4-anf-hco-review';
  render(<MemoryRouter><EmployeeTaskDetail row={{...row,brand_id,application_id,state:'EXPIRED'}} brands={[]}
    apps={[{...app,application_id}]}/></MemoryRouter>);
  expect(screen.getByRole('link',{name:'沿用品牌和应用新建任务'}).getAttribute('href'))
    .toBe('/workspace/create?brand_id='+brand_id+'&module=P4&application_id='+application_id);
  expect(reviewRequest).not.toHaveBeenCalled();
});

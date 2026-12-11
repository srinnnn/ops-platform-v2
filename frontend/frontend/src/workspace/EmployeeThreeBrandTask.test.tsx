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

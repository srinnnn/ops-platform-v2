import {MemoryRouter} from 'react-router-dom';
import React from 'react';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {TaskStepNotApplied} from '../api/taskStepFailure';
import {webcrypto} from 'node:crypto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import EmployeeTaskDetail from './EmployeeTaskDetail';
import {coreAll,coreRequest} from '../api/core';
import {reviewRequest} from './reviewEnrollment';
import {prepareReviewTask,readReviewSubmission,reviewSettingsConfirmed} from './reviewTaskSubmission';
import {saveExecutionName} from '../api/executionNames';
vi.mock('../api/executionNames',async original=>({...await original<typeof import('../api/executionNames')>(),saveExecutionName:vi.fn()}));
vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreAll:vi.fn(),coreRequest:vi.fn()}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'owner',revision:1,is_superadmin:false}})}));
vi.mock('./reviewEnrollment',async original=>({...await original<typeof import('./reviewEnrollment')>(),reviewRequest:vi.fn()}));
vi.mock('./reviewTaskSubmission',async original=>({...await original<typeof import('./reviewTaskSubmission')>(),reviewSettingsConfirmed:vi.fn()}));
const child=vi.hoisted(()=>vi.fn());
vi.mock('./EnrolledReview',()=>({default:(props:unknown)=>{child(props);return <section aria-label="原三品牌结果"/>;}}));
vi.mock('./PilotReview',()=>({default:(props:unknown)=>{child(props);return <section aria-label="原三品牌结果"/>;}}));
const row={brand_id:'44fb5b8cf9f4700a8ca57bd06605377e',application_id:'p4-columbia-review',task_id:'a'.repeat(32),execution_id:'original-eid',state:'EXECUTION_COMPLETED',created_at:'2026-12-10'};
const app={application_id:row.application_id,module_id:'P4',active:true,revision:1,actions:['view','execute','file.upload'],name:'Columbia'};
const task={...row,employee_id:'owner',shop_id:'synthetic-shop',standard_sha256:'b'.repeat(64),state:'COMPLETED'};
beforeEach(()=>{localStorage.clear();vi.mocked(reviewRequest).mockResolvedValue(task);vi.mocked(reviewSettingsConfirmed).mockResolvedValue(true);});
afterEach(()=>{cleanup();vi.resetAllMocks();vi.unstubAllGlobals();});
it.each([
  ['842552234f8c9496f6c55ba2359ae221','p4-rapido-review'],
  ['b3fcfcc319ba669fae2a92780cc62601','p4-bape-price-verification'],
])('全部品牌核实原单权限后只读结果，撤权即关闭原结果 %s',async(brand_id,application_id)=>{
  const original={...row,brand_id,application_id};
  const brand={brand_id,status:'ACTIVE',name:'合成品牌',revision:1,access_epoch:1};
  const permission={employee_id:'owner',brand_id,authorization_revision:1,permissions:[{module_id:'P4',application_id,action:'view'}]};
  vi.mocked(coreAll).mockResolvedValue([{...app,application_id}]);
  vi.mocked(coreRequest).mockResolvedValueOnce(permission).mockResolvedValueOnce({...permission,permissions:[]});
  vi.mocked(reviewRequest).mockResolvedValue({...task,brand_id,application_id,shop_id:application_id==='p4-bape-price-verification'?'22':'synthetic-shop'});
  const view=render(<EmployeeTaskDetail row={original} brands={[brand]} apps={[]}/>);
  await screen.findByRole('region',{name:'原三品牌结果'});
  expect(coreAll).toHaveBeenCalledWith('/applications?brand_id='+brand_id,expect.anything());
  expect(reviewRequest).toHaveBeenCalledTimes(1);
  const props=child.mock.calls.at(-1)![0];
  if(application_id==='p4-bape-price-verification')expect(props).toMatchObject({canCreate:false,canExecute:false,canRetryArchive:false});
  else expect(props.actions).toEqual(['view']);
  view.rerender(<EmployeeTaskDetail row={original} brands={[{...brand,access_epoch:2}]} apps={[]}/>);
  expect(screen.queryByRole('region',{name:'原三品牌结果'})).toBeNull();
  await screen.findByText('当前账号无权查看此任务。');
  expect(reviewRequest).toHaveBeenCalledTimes(1);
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
it('关闭后重开：原电脑确认不从历史恢复，须明确手动继续，完成后不再展示待办',async()=>{
  vi.stubGlobal('crypto',webcrypto);
  vi.stubGlobal('navigator',{locks:{request:async(_key:unknown,_opts:unknown,fn:(lock:object)=>unknown)=>fn({})}});
  const queued={...task,state:'QUEUED',operation:'web'};
  const scope={employee_id:task.employee_id,brand_id:task.brand_id,application_id:task.application_id,shop_id:task.shop_id};
  vi.mocked(reviewRequest).mockResolvedValue(queued);
  await prepareReviewTask(scope,{}, {taskName:'本人任务',plannedTime:null},async()=>queued,new AbortController().signal,
    {confirmed:{},intent:{computer:{} as never,operation:'web',stillSelected:()=>true}});
  const open=()=>render(<EmployeeTaskDetail row={{...row,state:'QUEUED'}} brands={[]} apps={[app]}/>);
  const initial=open();
  await screen.findByText('我确认手动继续原任务');initial.unmount();
  open();
  const resume=await screen.findByRole('button',{name:'核对并继续原任务'}) as HTMLButtonElement;
  expect(resume.disabled).toBe(true);
  expect(child.mock.calls.at(-1)![0].actions).not.toContain('execute');
  expect(saveExecutionName).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('checkbox',{name:'我确认手动继续原任务'}));
  fireEvent.click(resume);
  await waitFor(()=>expect(readReviewSubmission(scope)).toBeNull());
  expect(saveExecutionName).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('我确认手动继续原任务')).toBeNull();
  expect(vi.mocked(reviewRequest).mock.calls.every(([path])=>path==='tasks/'+task.task_id)).toBe(true);
});
it('待办请求挂起时切换应用版本，旧响应不能污染新操作或占住按钮',async()=>{
  vi.stubGlobal('crypto',webcrypto);
  vi.stubGlobal('navigator',{locks:{request:async(_key:unknown,_opts:unknown,fn:(lock:object)=>unknown)=>fn({})}});
  const queued={...task,state:'QUEUED'};
  const scope={employee_id:task.employee_id,brand_id:task.brand_id,application_id:task.application_id,shop_id:task.shop_id};
  vi.mocked(reviewRequest).mockResolvedValue(queued);
  await prepareReviewTask(scope,{}, {taskName:'原待办',plannedTime:null},async()=>queued,new AbortController().signal);
  let reject!:(e:Error)=>void;
  vi.mocked(saveExecutionName).mockImplementationOnce(()=>new Promise((_,fail)=>{reject=fail;}));
  const view=(revision:number)=><EmployeeTaskDetail row={{...row,state:'QUEUED'}} brands={[]} apps={[{...app,revision}]}/>;
  const page=render(view(1));
  fireEvent.click(await screen.findByRole('button',{name:'核对并继续原任务'}));
  await waitFor(()=>expect(saveExecutionName).toHaveBeenCalledTimes(1));
  const signal=vi.mocked(saveExecutionName).mock.calls[0][3];
  page.rerender(view(2));
  expect(signal.aborted).toBe(true);
  const resume=await screen.findByRole('button',{name:'核对并继续原任务'});
  expect(resume.matches(':disabled')).toBe(false);
  await act(async()=>{reject(new TaskStepNotApplied('notification','old-op'));});
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByText('本次不发送飞书通知')).toBeNull();
  fireEvent.click(resume);
  await waitFor(()=>expect(readReviewSubmission(scope)).toBeNull());
});
it.each([
  ['ARCHIVE_PENDING',true,true,false,true],
  ['UPLOAD_PENDING',true,true,false,true],
  ['QUEUED',true,true,true,true],
  ['UNKNOWN',true,true,false,false],
  ['OUTCOME_UNKNOWN',true,true,false,false],
  ['ARCHIVE_PENDING',false,true,false,false],
  ['ARCHIVE_PENDING',true,false,false,false],
] as const)('BAPE 原任务 %s，设置确认 %s、上传权限 %s 时，分别授权启动和补交',async(state,ready,upload,canExecute,canRetryArchive)=>{
  const current={...row,brand_id:'b3fcfcc319ba669fae2a92780cc62601',application_id:'p4-bape-price-verification',state};
  vi.mocked(reviewRequest).mockResolvedValue({...task,...current,file_archive:{inputs:{state:'VERIFIED'},output:{state:'PENDING'}}});
  vi.mocked(reviewSettingsConfirmed).mockResolvedValue(ready);
  render(<EmployeeTaskDetail row={current} brands={[]} apps={[{...app,application_id:current.application_id,
    actions:upload?app.actions:['view','execute']}]}/>);
  await screen.findByRole('region',{name:'原三品牌结果'});
  expect(child.mock.calls.at(-1)![0]).toMatchObject({openTask:current.task_id,expectedExecution:current.execution_id,
    canCreate:false,canExecute,canRetryArchive});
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

it.each([
  ['22',true,'2099-01-01T08:00:00Z',true],
  ['22',true,'2001-01-01T08:00:00Z',false],
  ['22',false,'2099-01-01T08:00:00Z',false],
  ['23',true,'2099-01-01T08:00:00Z',false],
] as const)('预约恢复限店22插件未到期原单 %s %s %s',async(shop_id,export_confirmed,scheduled_for,canExecute)=>{
  const current={...row,brand_id:'b3fcfcc319ba669fae2a92780cc62601',application_id:'p4-bape-price-verification',state:'SCHEDULED'};
  vi.mocked(reviewRequest).mockResolvedValue({...task,...current,shop_id,export_confirmed,scheduled_for});
  vi.mocked(reviewSettingsConfirmed).mockResolvedValue(true);
  render(<EmployeeTaskDetail row={current} brands={[]} apps={[{...app,application_id:current.application_id}]}/>);
  await screen.findByRole('region',{name:'原三品牌结果'});
  expect(child.mock.calls.at(-1)![0]).toMatchObject({openTask:current.task_id,canCreate:false,canExecute});
});

vi.mock('../api/anfPreflight',()=>({verifyActivity:vi.fn(async()=>{})}));
import React from 'react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter,Route,Routes} from 'react-router-dom';
import {ApiError,coreAll,coreList,coreRequest,type CoreEmployee} from '../api/core';
import {anfApplication,prepareAnfWorkbook,previewAnfWorkbook,type AnfTask} from '../api/anfReview';
import * as submissions from '../api/anfReviewSubmission';
import {saveExecutionName} from '../api/executionNames';
import {registerBrowserStart} from '../api/anfBrowserJobs';
import {readReviewCollection} from '../api/reviewCollections';
import TaskLaunch from './TaskLaunch';
import EmployeeWorkspace from './EmployeeWorkspace';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreAll:vi.fn(),coreRequest:vi.fn(),coreList:vi.fn()}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user,logout:vi.fn()})}));
vi.mock('../api/anfReview',async original=>({...await original<typeof import('../api/anfReview')>(),prepareAnfWorkbook:vi.fn(),previewAnfWorkbook:vi.fn()}));
vi.mock('../api/anfReviewSubmission',()=>({getPendingAnfSubmission:vi.fn(),startAnfSubmission:vi.fn(),resumeAnfSubmission:vi.fn(),archiveCompletedAnfSubmission:vi.fn()}));
vi.mock('../api/executionNames',async original=>({...await original<typeof import('../api/executionNames')>(),saveExecutionName:vi.fn()}));
vi.mock('../api/anfBrowserJobs',async original=>({...await original<typeof import('../api/anfBrowserJobs')>(),registerBrowserStart:vi.fn()}));
vi.mock('../api/reviewCollections',async original=>({...await original<typeof import('../api/reviewCollections')>(),readReviewCollection:vi.fn()}));
vi.mock('./AnfBrowserComparison',()=>({checkBrowserPlugin:async()=>true}));
vi.mock('./AnfReviewCollectionDetail',()=>({CollectionDetail:()=>null}));

const user:CoreEmployee={employee_id:'fixture-owner',name:'合成员工',status:'ACTIVE',revision:1,is_superadmin:false};
beforeEach(()=>{
  vi.mocked(coreAll).mockResolvedValue([]);
  vi.mocked(coreList).mockResolvedValue({items:[],next_cursor:null});
});
afterEach(()=>{cleanup();localStorage.clear();vi.unstubAllGlobals();vi.resetAllMocks();});

it.each([
  ['品牌',503],['应用',503],['权限',503],['权限',401],['应用',403],['品牌',404],['缺少上传权限',200],
] as const)('从我的操作返回时，%s 目录核对 %s，临时失败保留原表，失权卸载',async(source,status)=>{
  if(!HTMLDialogElement.prototype.showModal){
    HTMLDialogElement.prototype.showModal=function(){this.open=true;};
    HTMLDialogElement.prototype.close=function(){this.open=false;};
  }
  const brand_id='ac21743329a6a4f80f7be4438c19c5ef',module_id='P4',application_id=anfApplication;
  const actions=['view','execute','file.upload'];
  let failing=false;
  const check=(step:string)=>{if(failing&&source===step)throw new ApiError(status,'UNAVAILABLE');};
  vi.mocked(coreAll).mockImplementation(async path=>{
    if(path==='/brands'){check('品牌');return [{brand_id,name:'HCO',status:'ACTIVE',access_epoch:1,revision:1}];}
    if(path.startsWith('/applications?')){check('应用');return [{application_id,module_id,name:'复查',actions,active:true,revision:1}];}
    return [];
  });
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path.startsWith('/me/permissions?')){
      check('权限');
      const allowed=failing&&source==='缺少上传权限'?actions.slice(0,2):actions;
      return {employee_id:user.employee_id,brand_id,permissions:allowed.map(action=>({module_id,application_id,action}))};
    }
    if(path.startsWith('/me/workbench-task-entry?'))return {brand_id,application_id,module_id,entry:'ANF_HCO_REVIEW',reason:'AVAILABLE'};
    return {items:[],next_cursor:null};
  });
  vi.mocked(coreList).mockResolvedValueOnce({items:[{operation_id:crypto.randomUUID(),operation_type:'execution.display-name.update',
    state:'PENDING',acknowledgement_state:'UNACKNOWLEDGED',acknowledgement_mode:null,available_acknowledgement_mode:null,
    acknowledgement_reason:null,acknowledged_at:null,acknowledged_by:null,created_at:'2026-12-18T00:00:00Z',updated_at:'2026-12-18T00:00:00Z'}],next_cursor:null});
  const preparation={key:crypto.randomUUID(),task_id:'review',employee_id:user.employee_id,original_state:'VERIFIED'};
  vi.mocked(prepareAnfWorkbook).mockResolvedValue({preparation,sheets:[{name:'商品',valid:true,price_flag_options:[]}]} as never);
  vi.mocked(previewAnfWorkbook).mockResolvedValue({preparation,preview_sha256:'b'.repeat(64),sheets:[]} as never);
  render(<MemoryRouter initialEntries={['/workspace/create?'+new URLSearchParams({brand_id,module:module_id,application_id})]}>
    <Routes><Route path="/workspace/:section" element={<EmployeeWorkspace user={user}><div/></EmployeeWorkspace>}/></Routes>
  </MemoryRouter>);
  await screen.findByText('暂无已保存的工作流模板。');
  fireEvent.change(screen.getByLabelText('任务名称'),{target:{value:'复查原任务'}});
  fireEvent.click(screen.getByRole('checkbox',{name:/通过飞书/}));
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  const input=await screen.findByLabelText('Excel 原表') as HTMLInputElement,file=new File(['test'],'plan.xlsx');
  fireEvent.change(input,{target:{files:[file]}});
  const activity=await screen.findByLabelText('活动编号') as HTMLInputElement;
  fireEvent.change(activity,{target:{value:'P123'}});
  const submit=screen.getByRole('button',{name:'确认原表并创建任务'}) as HTMLButtonElement;
  fireEvent.click(submit);
  await screen.findByRole('link',{name:'我的操作'});
  const hidden=vi.spyOn(document,'hidden','get').mockReturnValue(true);
  fireEvent(document,new Event('visibilitychange'));
  expect(input.closest('[hidden][inert]')).toBeTruthy();
  failing=true;
  hidden.mockReturnValue(false);
  fireEvent(document,new Event('visibilitychange'));
  if(status===503){
    const retry=await screen.findByRole('button',{name:'重新核对'});
    expect(input.isConnected).toBe(true);
    expect(input.closest('[hidden][inert]')).toBeTruthy();
    expect(submit.disabled).toBe(true);
    failing=false;
    fireEvent.click(retry);
    await waitFor(()=>expect(submit.disabled).toBe(false));
    expect(screen.getByLabelText('Excel 原表')).toBe(input);
    expect(input.files?.[0]).toBe(file);
    expect(screen.getByLabelText('活动编号')).toBe(activity);
    expect(activity.value).toBe('P123');
    expect(input.closest('[hidden]')).toBeNull();
  }else{
    await waitFor(()=>expect(input.isConnected).toBe(false));
    expect(screen.queryByLabelText('Excel 原表')).toBeNull();
  }
  expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
  expect(submissions.resumeAnfSubmission).not.toHaveBeenCalled();
  expect(saveExecutionName).not.toHaveBeenCalled();
  expect(registerBrowserStart).not.toHaveBeenCalled();
});

it.each([
  ['ac21743329a6a4f80f7be4438c19c5ef','HCO0S01',503],
  ['e4df136a99874a164cf5910e8f8921c9','ANF0S01',503],
  ['ac21743329a6a4f80f7be4438c19c5ef','HCO0S01',403],
] as const)('派发后核权失败，暂时中断保留原表，明确失权停止原任务登记 %s %s %s',async(brand_id,shop_id,status)=>{
  vi.stubGlobal('navigator',{locks:{request:async (_:string,_options:unknown,work:(lock:object)=>unknown)=>work({})}});
  const scope={employee_id:'fixture-owner',brand_id,application_id:anfApplication,shop_id};
  const app={application_id:anfApplication,module_id:'P4',name:'活动复查',actions:['view','execute','file.upload'],active:true,revision:1};
  const preparation={key:crypto.randomUUID(),task_id:'review',employee_id:scope.employee_id,original_state:'VERIFIED'};
  const task={...scope,task_id:preparation.task_id,execution_id:'run',execution_device:'browser',state:'QUEUED'} as AnfTask;
  let failing=false,journal:submissions.AnfSubmission|null=null;
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(!path.startsWith('/me/workbench-task-entry?'))return {items:[],next_cursor:null};
    if(failing)throw new ApiError(status,status===403?'PERMISSION_DENIED':'SERVICE_UNAVAILABLE');
    return {brand_id,application_id:anfApplication,module_id:'P4',entry:'ANF_HCO_REVIEW',reason:'AVAILABLE'};
  });
  vi.mocked(prepareAnfWorkbook).mockResolvedValue({preparation,sheets:[{name:'商品',valid:true,price_flag_options:[]}]} as never);
  vi.mocked(previewAnfWorkbook).mockResolvedValue({preparation,preview_sha256:'b'.repeat(64),sheets:[]} as never);
  vi.mocked(submissions.getPendingAnfSubmission).mockImplementation(()=>journal);
  vi.mocked(submissions.startAnfSubmission).mockImplementation(async()=>journal={key:preparation.key,task_id:task.task_id,
    preparation,execution_device:'browser',attempted:{create:false,upload:false,dispatch:false}} as submissions.AnfSubmission);
  vi.mocked(submissions.resumeAnfSubmission).mockImplementation(async()=>{journal={...journal!,phase:'COMPLETE',execution_id:task.execution_id};return task;});
  vi.mocked(readReviewCollection).mockResolvedValue(task as never);
  let release!:()=>void;
  const lookup=new Promise<void>(resolve=>{release=resolve;});
  const write=vi.fn(),close=vi.fn();
  vi.mocked(saveExecutionName).mockImplementation(async(_actor,id,name,_signal,beforeWrite)=>{
    await lookup;
    await beforeWrite!();
    write(id,name.display_name);
    return {execution_id:id,display_name:name.display_name,revision:1};
  });
  const page=(accessSnapshot:object)=><MemoryRouter initialEntries={['/workspace/create?'+new URLSearchParams({brand_id,module:'P4',application_id:anfApplication})]}>
    <TaskLaunch employee={scope.employee_id} brand={brand_id} apps={[app]} onClose={close}
      directory={{brands:[{brand_id,name:shop_id,status:'ACTIVE',access_epoch:1,revision:1}],accessSnapshot}}/>
  </MemoryRouter>;
  const view=render(page({}));
  fireEvent.change(screen.getByLabelText('任务名称'),{target:{value:'本次活动复查'}});
  fireEvent.click(screen.getByRole('checkbox',{name:/通过飞书/}));
  await screen.findByText('暂无已保存的工作流模板。');
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  const input=await screen.findByLabelText('Excel 原表') as HTMLInputElement,file=new File(['test'],'plan.xlsx');
  fireEvent.change(input,{target:{files:[file]}});
  fireEvent.change(await screen.findByLabelText('活动编号'),{target:{value:'P123'}});
  fireEvent.click(screen.getByRole('button',{name:'确认原表并创建任务'}));
  await waitFor(()=>expect(saveExecutionName).toHaveBeenCalledOnce());
  failing=true;
  view.rerender(page({}));
  await screen.findByText(status===403?'当前账号无权使用该应用创建任务。':'暂时无法核对应用状态。');
  await act(async()=>release());
  expect(write).not.toHaveBeenCalled();
  expect(registerBrowserStart).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  if(status===403){
    expect(input.isConnected).toBe(false);
    expect(vi.mocked(saveExecutionName).mock.calls[0][3].aborted).toBe(true);
    return;
  }
  expect(input.isConnected).toBe(true);
  expect(input.closest('[hidden][inert]')).toBeTruthy();
  expect(input.files?.[0]).toBe(file);
  failing=false;
  fireEvent.click(screen.getByRole('button',{name:'重新核对'}));
  await waitFor(()=>expect(close).toHaveBeenCalledOnce());
  expect(submissions.resumeAnfSubmission).toHaveBeenCalledOnce();
  expect(write.mock.calls).toEqual([['run','本次活动复查']]);
  expect(registerBrowserStart).toHaveBeenCalledOnce();
  expect(registerBrowserStart).toHaveBeenCalledWith(scope,task,'本次活动复查',expect.any(AbortSignal));
});

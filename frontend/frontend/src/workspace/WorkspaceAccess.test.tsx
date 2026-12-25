import React from 'react';
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Link, MemoryRouter, Route, Routes} from 'react-router-dom';
import EmployeeWorkspace from './EmployeeWorkspace';
import {ApiError, coreAll, coreRequest, type CoreEmployee} from '../api/core';
import type {Permissions} from './catalog';
import {readBrandMembership} from '../api/management';

vi.mock('../api/core', async original => ({
  ...await original<typeof import('../api/core')>(), coreAll: vi.fn(), coreRequest: vi.fn(),
}));
vi.mock('../api/management', async original => ({
  ...await original<typeof import('../api/management')>(), readBrandMembership: vi.fn(),
}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:signedIn,logout:vi.fn()})}));

const employee: CoreEmployee = {employee_id:'employee',name:'测试员工',status:'ACTIVE',revision:1,is_superadmin:false};
let signedIn=employee;
const brand='alpha';
const app='sample-review';
const brands=[{brand_id:brand,name:'测试品牌',status:'ACTIVE',access_epoch:1,revision:1}];
const application={application_id:app,module_id:'P4',name:'示例复查',active:true,revision:1,actions:['view','execute','file.upload']};
const permissionsPath='/me/permissions?brand_id=alpha';
const workspaceTasks='/me/platform-tasks?module_id=P4&view=tasks&brand_id=alpha';
const scheduledTasks='/me/platform-tasks?brand_id=alpha&status=scheduled';
const emptyWorkspace='当前品牌在此工作台没有可查看的应用。';

function scope(actions: string[]): Permissions {
  return {employee_id:employee.employee_id,brand_id:brand,authorization_revision:1,
    permissions:actions.map(action=>({module_id:'P4',application_id:app,action}))};
}
function workspace(user=employee,section='workbench-p4') {
  signedIn=user;
  return <MemoryRouter initialEntries={['/workspace/'+section+'?brand_id='+brand]}>
    <Link to="/workspace/workbench-p4?brand_id=other">测试切换品牌</Link><Routes>
      <Route path="/workspace/:section" element={<EmployeeWorkspace user={user}/>}/>
    </Routes>
  </MemoryRouter>;
}
function pending<T>() {
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}
function expectReads(...paths:string[]) {
  expect(vi.mocked(coreRequest).mock.calls.map(([path])=>path)).toEqual(paths);
  expect(vi.mocked(coreRequest).mock.calls.every(([,options])=>!options?.method || options.method==='GET')).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
}
beforeEach(()=>{
  vi.mocked(coreAll).mockImplementation(async path=>path==='/brands'?brands:[application] as any);
  vi.mocked(coreRequest).mockImplementation(async path=>path===permissionsPath?scope(['view','execute','file.upload']):{source:'core_executions',items:[]});
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({items:[],next_cursor:null})));
});
afterEach(()=>{cleanup();vi.resetAllMocks();vi.unstubAllGlobals();});

describe('公共工作台按员工、品牌和应用核对授权',()=>{
  it.each<[string,Permissions,string]>([
    ['品牌不匹配',{...scope(['view']),brand_id:'another'},'工作范围暂时无法读取，请刷新后再试。'],
    ['员工不匹配',{...scope(['view']),employee_id:'another'},'工作范围暂时无法读取，请刷新后再试。'],
    ['缺少查看权限',scope(['execute']),emptyWorkspace],
    ['其他模块的查看权限',{...scope([]),permissions:[{application_id:app,module_id:'P3',action:'view'}]},emptyWorkspace],
    ['其他应用的查看权限',{...scope([]),permissions:[{application_id:'another',module_id:'P4',action:'view'}]},emptyWorkspace],
  ])('模块清单拒绝%s',async(_label,permission,message)=>{
    vi.mocked(coreRequest).mockResolvedValue(permission);
    render(workspace());
    await screen.findByText(message);
    expect(screen.queryByText(application.name)).toBeNull();
    expectReads(permissionsPath);
  });

  it.each([401,403])('目录拒绝后不加载业务数据 %s',async status=>{
    vi.mocked(coreAll).mockRejectedValue(new ApiError(status,'PERMISSION_DENIED'));
    render(workspace());
    await screen.findByText('当前账号已无权读取该工作范围。');
    expect(coreAll).toHaveBeenCalledWith('/brands',expect.any(AbortSignal));
    expect(screen.queryByText(application.name)).toBeNull();
    expectReads();
  });

  it('目录管理员没有品牌成员资格时不能从直链打开业务',async()=>{
    vi.mocked(readBrandMembership).mockResolvedValue({effective:false} as Awaited<ReturnType<typeof readBrandMembership>>);
    render(workspace({...employee,is_superadmin:true}));
    await screen.findByText(emptyWorkspace);
    expect(readBrandMembership).toHaveBeenCalledWith(employee.employee_id,brand,expect.any(AbortSignal));
    expect(screen.queryByText(application.name)).toBeNull();
    expectReads(permissionsPath);
  });

  it('切换员工后拒绝迟到的上一个员工授权',async()=>{
    const old=pending<Permissions>();
    vi.mocked(coreRequest).mockImplementationOnce(()=>old.promise).mockResolvedValue({...scope([]),employee_id:'next'});
    const view=render(workspace());
    await waitFor(()=>expect(coreRequest).toHaveBeenCalledOnce());
    const previous=vi.mocked(coreRequest).mock.calls[0][1]?.signal;
    view.rerender(workspace({...employee,employee_id:'next'}));
    await screen.findByText(emptyWorkspace);
    expect(previous?.aborted).toBe(true);
    await act(async()=>old.resolve(scope(['view','execute'])));
    expect(screen.queryByText(application.name)).toBeNull();
    expectReads(permissionsPath,permissionsPath);
  });

  it('品牌切换使尚未完成的授权读取失效',async()=>{
    const old=pending<Permissions>();
    vi.mocked(coreRequest).mockImplementationOnce(()=>old.promise);
    render(workspace());
    await waitFor(()=>expect(coreRequest).toHaveBeenCalledOnce());
    const previous=vi.mocked(coreRequest).mock.calls[0][1]?.signal;
    fireEvent.click(screen.getByRole('link',{name:'测试切换品牌'}));
    await screen.findByText('该品牌不存在或当前账号无权访问。');
    expect(previous?.aborted).toBe(true);
    await act(async()=>old.resolve(scope(['view','execute','file.upload'])));
    expect(screen.queryByText(application.name)).toBeNull();
    expectReads(permissionsPath);
  });

  it.each([
    {kind:'普通应用',actions:['view'],app:application},
    {kind:'旧促销应用',actions:['view'],app:{...application,promotion_platform:true}},
    {kind:'旧促销应用',actions:['view','execute'],app:{...application,promotion_platform:true}},
  ])('只读展示$kind，授权为 $actions',async({actions,app})=>{
    vi.mocked(coreAll).mockImplementation(async path=>path==='/brands'?brands:[app] as any);
    vi.mocked(coreRequest).mockResolvedValueOnce(scope(actions));
    render(workspace());
    await screen.findByText(application.name);
    await screen.findByText('当前可见范围没有平台派发记录。');
    expect(screen.getByText('仅可查看')).toBeTruthy();
    expect(screen.queryByRole('link',{name:/示例复查/})).toBeNull();
    expect(screen.queryByRole('button',{name:/示例复查/})).toBeNull();
    expect(document.querySelector('iframe')).toBeNull();
    expectReads(permissionsPath,workspaceTasks);
  });

  it('执行计划只读取本人有权查看的已排期记录，全部撤权后清空且不再查询',async()=>{
    const plan={brand_id:brand,application_id:app,execution_id:'exec-1',task_id:'task-1',state:'SCHEDULED',
      display_name:'我的待执行任务',created_at:'2026-12-02T02:00:00Z',scheduled_for:'2026-12-05T02:30:00Z'};
    vi.mocked(coreRequest).mockResolvedValueOnce(scope(['view']))
      .mockResolvedValueOnce({source:'core_executions',items:[]})
      .mockResolvedValueOnce({source:'core_executions',items:[plan]});
    const view=render(workspace(employee,'execution-plans'));
    await screen.findByText('当前可见范围没有待执行计划。');
    expectReads(permissionsPath,scheduledTasks);
    fireEvent.click(screen.getByRole('button',{name:'刷新执行计划'}));
    await screen.findByText(plan.display_name);
    expect(screen.getByText(plan.display_name).closest('summary')?.querySelector('time')?.dateTime).toBe(plan.scheduled_for);
    expectReads(permissionsPath,scheduledTasks,scheduledTasks);
    vi.mocked(coreRequest).mockClear().mockResolvedValue(scope([]));
    view.rerender(workspace({...employee,revision:2},'execution-plans'));
    await screen.findByText('当前范围没有可查看的执行计划。');
    expect(screen.queryByText(plan.display_name)).toBeNull();
    expect(screen.queryByText('当前可见范围没有待执行计划。')).toBeNull();
    expectReads(permissionsPath);
  });
});

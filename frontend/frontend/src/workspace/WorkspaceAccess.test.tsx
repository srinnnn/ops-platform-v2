import React from 'react';
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Link, MemoryRouter, Route, Routes} from 'react-router-dom';
import EmployeeWorkspace from './EmployeeWorkspace';
import {ApiError, coreAll, coreRequest, type CoreEmployee} from '../api/core';
const brand='alpha';
const app='p4-anf-hco-review';
import type {Permissions} from './catalog';
import {readBrandMembership} from '../api/management';

vi.mock('../api/core', async original => ({
  ...await original<typeof import('../api/core')>(), coreAll: vi.fn(), coreRequest: vi.fn(),
}));
vi.mock('../api/management', async original => ({
  ...await original<typeof import('../api/management')>(), readBrandMembership: vi.fn(),
}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:employee,logout:vi.fn()})}));
const employee: CoreEmployee = {employee_id:'employee',name:'测试员工',status:'ACTIVE',revision:1,is_superadmin:false};
const brands = [{brand_id:brand,name:'测试品牌',status:'ACTIVE',access_epoch:1,revision:1}];
const apps = [{application_id:app,module_id:'P4',name:'活动复查',active:true,revision:1,actions:['view','execute','file.upload']}];
function scope(actions: string[]): Permissions {
  return {employee_id:employee.employee_id,brand_id:brand,authorization_revision:1,
    permissions:actions.map(action=>({module_id:'P4',application_id:app,action}))};
}
function workspace(user=employee) {
  return <MemoryRouter initialEntries={['/workspace/p4?brand_id='+brand]}>
    <Link to="/workspace/p4?brand_id=other">测试切换品牌</Link><Routes><Route path="/workspace/:section" element={<EmployeeWorkspace user={user}/>}/></Routes>
  </MemoryRouter>;
}
function pending<T>() {
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}
beforeEach(()=>{
  vi.mocked(coreAll).mockImplementation(async(path)=>path==='/brands'?brands:apps as any);
  vi.mocked(coreRequest).mockResolvedValue(scope(['view','execute','file.upload']));
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({items:[],next_cursor:null})));
});
afterEach(()=>{cleanup();vi.resetAllMocks();vi.unstubAllGlobals();});

// Historical Functions are not part of the base release. Retain these assertions
// for the separately reviewed reintroduction of the historical workspace.
describe.skip('历史专项工作站验证（模块重新接入时恢复）',()=>{
it.each([
  ['品牌不匹配',{...scope(['view']),brand_id:'another'}],
  ['员工不匹配',{...scope(['view']),employee_id:'another'}],
  ['缺少查看权限',scope(['execute'])],
  ['其他模块的查看权限',{...scope([]),permissions:[{application_id:app,module_id:'P3',action:'view'}]}],
])('模块清单须通过当前员工、品牌、模块与查看权限检查：%s',async(_label,permission)=>{
  vi.mocked(coreRequest).mockResolvedValue(permission);
  render(workspace());
  await waitFor(()=>expect(screen.queryAllByText(/暂无可用应用|当前范围暂无|暂时无法读取/).length).toBeGreaterThan(0));
  expect(screen.queryByText('活动复查')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([401,403])('目录拒绝后不加载业务数据：%s',async status=>{
  vi.mocked(coreAll).mockRejectedValue(new ApiError(status,'PERMISSION_DENIED'));
  render(workspace());
  await waitFor(()=>expect(coreAll).toHaveBeenCalled());
  await act(async()=>{});
  expect(screen.queryByText('活动复查')).toBeNull();
  expect(coreRequest).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('目录管理员没有品牌成员资格时不能从直链打开业务',async()=>{
  vi.mocked(readBrandMembership).mockResolvedValue({effective:false} as Awaited<ReturnType<typeof readBrandMembership>>);
  render(workspace({...employee,is_superadmin:true}));
  await waitFor(()=>expect(screen.queryAllByText(/暂无可用应用|当前范围暂无/).length).toBeGreaterThan(0));
  expect(readBrandMembership).toHaveBeenCalledWith(employee.employee_id,brand,expect.anything());
  expect(fetch).not.toHaveBeenCalled();
});

it('切换员工后拒绝迟到的上一个员工授权',async()=>{
  const old=pending<Permissions>();
  let previous:AbortSignal|undefined;
  vi.mocked(coreRequest).mockImplementationOnce(async(_path,options)=>{
    previous=options?.signal ?? undefined;
    return old.promise as any;
  }).mockResolvedValue({...scope([]),employee_id:'next'});
  const view=render(workspace());
  await waitFor(()=>expect(coreRequest).toHaveBeenCalledOnce());
  view.rerender(workspace({...employee,employee_id:'next'}));
  await waitFor(()=>expect(screen.queryAllByText(/暂无可用应用|当前范围暂无/).length).toBeGreaterThan(0));
  expect(previous?.aborted).toBe(true);
  await act(async()=>old.resolve(scope(['view','execute'])));
  expect(screen.queryByText('活动复查')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it('品牌切换使尚未完成的授权读取失效',async()=>{
  const old=pending<Permissions>();
  vi.mocked(coreRequest).mockImplementationOnce(async()=>old.promise as any);
  render(workspace());
  await waitFor(()=>expect(coreRequest).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole('link',{name:'测试切换品牌'}));
  await waitFor(()=>expect(screen.queryAllByText(/该品牌不存在或当前账号无权访问/).length).toBeGreaterThan(0));
  await act(async()=>old.resolve(scope(['view','execute','file.upload'])));
  expect(screen.queryByText('活动复查')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([{actions:['view']},{actions:['view','execute']}])('模块清单只读展示已授权应用：$actions',async({actions})=>{
  vi.mocked(coreRequest).mockResolvedValue(scope(actions));
  render(workspace());
  await screen.findByText('活动复查');
  expect(screen.queryByRole('link',{name:/活动复查/})).toBeNull();
  expect(screen.queryByRole('button',{name:/活动复查/})).toBeNull();
  expect(document.querySelector('iframe')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it('执行计划只读取当前员工有权查看的 Core 计划，撤权后清空',async()=>{
  const id='f394db42f21dc0b14546113c6bad3224';
  const scheduledApp={...apps[0],application_id:'p4-biore-review'};
  vi.mocked(coreAll).mockImplementation(async path=>path==='/brands'?[{...brands[0],brand_id:id}]:[scheduledApp] as any);
  vi.mocked(coreRequest).mockResolvedValue({...scope([]),brand_id:id,permissions:[{module_id:'P4',application_id:scheduledApp.application_id,action:'view'}]});
  const page=(revision:number)=><MemoryRouter initialEntries={['/workspace/plans?brand_id='+id]}><Routes>
    <Route path="/workspace/:section" element={<EmployeeWorkspace user={{...employee,revision}}/>}/></Routes></MemoryRouter>;
  const view=render(page(1));
  await screen.findByText('当前没有复查计划。');
  expect(fetch).toHaveBeenCalledWith('/api/core/v1/automation/my-review-schedules',expect.anything());
  vi.mocked(fetch).mockClear();
  vi.mocked(coreRequest).mockResolvedValue({...scope([]),brand_id:id});
  view.rerender(page(2));
  await screen.findByText('当前范围没有可查看的执行计划。');
  expect(screen.queryByText('当前没有复查计划。')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});
});

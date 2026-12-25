import React, {useState} from 'react';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {coreAll, coreRequest} from '../api/core';
import {
  defaultWorkbenchRegistrations, resolveDetailRegistration, resolveLaunchRegistration,
  type WorkbenchAppRegistration, type WorkbenchLaunchContext,
} from './appRegistry';
import EmployeeTaskDetail from './EmployeeTaskDetail';
import TaskLaunch, {taskCreationPath} from './TaskLaunch';

vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'owner',revision:1,is_superadmin:false}})}));
vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreAll:vi.fn(),coreRequest:vi.fn()}));
beforeEach(()=>{vi.mocked(coreAll).mockResolvedValue([]);});
afterEach(()=>{cleanup();vi.resetAllMocks();});

const brand={brand_id:'alpha',name:'甲品牌',status:'ACTIVE',access_epoch:1,revision:1};
const app={application_id:'example',module_id:'P4',name:'示例应用',actions:['view','execute'],active:true,revision:1};
const row={brand_id:brand.brand_id,application_id:app.application_id,execution_id:'exec-1',task_id:'task-1',
  state:'EXECUTION_COMPLETED',created_at:'2026-12-25T00:00:00Z'};
const scope={brandId:brand.brand_id,moduleId:app.module_id,applicationId:app.application_id,entry:'EXAMPLE'};
const response={brand_id:brand.brand_id,module_id:app.module_id,application_id:app.application_id,entry:scope.entry,reason:'AVAILABLE'};
const path=taskCreationPath(brand.brand_id,app.module_id,app.application_id);

function Draft() {
  const [text,setText]=useState('');
  return <input aria-label="应用草稿" value={text} onChange={event=>setText(event.target.value)}/>;
}
const registration:WorkbenchAppRegistration={
  id:'example',matchEntry:value=>value.entry===scope.entry,LaunchPanel:Draft,
  matchTask:(task,application)=>task.application_id===application.application_id,TaskDetailPanel:Draft,
};

it('默认注册表冻结且为空，只返回同时提供对应视图和匹配条件的唯一注册项',()=>{
  expect(Object.isFrozen(defaultWorkbenchRegistrations)).toBe(true);
  expect(defaultWorkbenchRegistrations).toHaveLength(0);
  expect(resolveLaunchRegistration(scope)).toBeNull();
  expect(resolveDetailRegistration(row,app)).toBeNull();
  const registrations=[
    {...registration,id:'no-panel',LaunchPanel:undefined,TaskDetailPanel:undefined},
    {...registration,id:'no-match',matchEntry:undefined,matchTask:undefined},
    registration,
  ];
  expect(resolveLaunchRegistration(scope,registrations)).toBe(registration);
  expect(resolveDetailRegistration(row,app,registrations)).toBe(registration);
});

it.each([
  {id:'  '},
  {id:registration.id,matchEntry:()=>false,matchTask:()=>false},
  {...registration,id:'also-matches'},
])('拒绝空标识、重复标识或多项命中 %j',other=>{
  expect(()=>resolveLaunchRegistration(scope,[registration,other])).toThrow();
  expect(()=>resolveDetailRegistration(row,app,[registration,other])).toThrow();
});

it('建单按当前品牌、应用和权限版本重建视图',async()=>{
  const other={...app,application_id:'other',name:'其他应用'};
  const matchEntry=vi.fn(()=>true);
  const registrations=[{...registration,matchEntry}];
  vi.mocked(coreRequest).mockImplementation(async url=>{
    const query=new URLSearchParams(url.split('?')[1]);
    return {...response,brand_id:query.get('brand_id'),application_id:query.get('application_id')};
  });
  const page=(brandId:string,revision=1)=><MemoryRouter initialEntries={[path]}>
    <TaskLaunch brand={brandId} employee="owner" apps={[app,{...other,revision}]} registrations={registrations}/>
  </MemoryRouter>;
  const {rerender}=render(page(brand.brand_id));
  async function editDraft() {
    const input=await screen.findByLabelText<HTMLInputElement>('应用草稿');
    expect(input.value).toBe('');
    fireEvent.change(input,{target:{value:'本次草稿'}});
    expect(input.value).toBe('本次草稿');
  }
  await editDraft();
  expect(matchEntry).toHaveBeenCalledWith(scope);
  rerender(page('beta'));
  await editDraft();
  fireEvent.change(screen.getByRole('combobox',{name:'应用'}),{target:{value:other.application_id}});
  await editDraft();
  expect(matchEntry).toHaveBeenLastCalledWith({...scope,brandId:'beta',applicationId:other.application_id});
  rerender(page('beta',2));
  await editDraft();
});

it('透传建单字段、模板和当前授权下的收件人，不显示平台验收提交按钮',async()=>{
  const onClose=vi.fn();
  const accessSnapshot={};
  const recipient_id='11111111-1111-1111-1111-111111111111';
  vi.mocked(coreRequest).mockResolvedValueOnce(response).mockResolvedValueOnce({
    state:'AVAILABLE',items:[{recipient_id,display_name:'本人'}],has_more:false,
  });
  vi.mocked(coreAll).mockResolvedValue([{...response,template_id:'shared',name:'共享模板',scope:'company',
    description:'',archived:false,can_use:true,revision:1}]);
  const LaunchPanel=vi.fn((_context:WorkbenchLaunchContext)=><Draft/>);
  render(<MemoryRouter initialEntries={[path+'&template_id=shared']}>
    <TaskLaunch brand={brand.brand_id} apps={[app]} directory={{brands:[brand],accessSnapshot}} employee="owner"
      onClose={onClose} registrations={[{...registration,LaunchPanel}]}/>
  </MemoryRouter>);
  await screen.findByRole('option',{name:'共享模板 · 公司模板'});
  fireEvent.change(screen.getByLabelText('任务名称'),{target:{value:'示例任务'}});
  await waitFor(()=>expect(LaunchPanel.mock.calls.at(-1)?.[0]).toEqual({
    employee:'owner',isSuperadmin:false,brand,brandId:brand.brand_id,application:app,entry:scope.entry,taskName:'示例任务',
    plannedTime:null,reminderTime:null,notify:true,recipient:{kind:'person',recipient_id},templateId:'shared',
    sensitive:false,accessSnapshot,onClose,
  }));
  expect(screen.queryByRole('button',{name:'创建任务'})).toBeNull();
  expect(screen.getByRole('button',{name:'取消'})).toBeTruthy();
});

it.each([{entry:'UNKNOWN'},{entry:''},{brand_id:'foreign'},{module_id:'P2'},{application_id:'foreign'}])(
  '拒绝未注册或范围不符的 AVAILABLE 应答，不读取模板和收件人 %j',async overrides=>{
    vi.mocked(coreRequest).mockResolvedValue({...response,...overrides});
    const LaunchPanel=vi.fn(Draft);
    render(<MemoryRouter initialEntries={[path]}>
      <TaskLaunch brand={brand.brand_id} employee="owner" apps={[app]} directory={{brands:[brand]}}
        registrations={[{...registration,LaunchPanel}]}/>
    </MemoryRouter>);
    expect((await screen.findByRole('alert')).textContent).toContain('暂时无法核对应用状态');
    expect(LaunchPanel).not.toHaveBeenCalled();
    expect(coreRequest).toHaveBeenCalledTimes(1);
    expect(coreAll).not.toHaveBeenCalled();
  },
);

it('无执行权限时不请求或匹配建单入口',()=>{
  const matchEntry=vi.fn(()=>true);
  render(<MemoryRouter initialEntries={[path]}>
    <TaskLaunch brand={brand.brand_id} employee="owner" apps={[{...app,actions:['view']}]}
      registrations={[{...registration,matchEntry}]}/>
  </MemoryRouter>);
  expect(coreRequest).not.toHaveBeenCalled();
  expect(matchEntry).not.toHaveBeenCalled();
  expect(screen.queryByLabelText('应用草稿')).toBeNull();
});

it('先核实查看权限再匹配详情，切换任务或权限版本时重建，撤权后卸载',()=>{
  const matchTask=vi.fn(()=>true);
  const TaskDetailPanel=vi.fn(Draft);
  const registrations=[{...registration,matchTask,TaskDetailPanel}];
  const page=(application:typeof app,task=row)=><EmployeeTaskDetail row={task} brands={[brand]} apps={[application]}
    registrations={registrations}/>;
  const denied={...app,actions:['execute']};
  const {rerender}=render(page(denied));
  expect(screen.getByText('当前账号无权查看此任务。')).toBeTruthy();
  expect(matchTask).not.toHaveBeenCalled();
  expect(TaskDetailPanel).not.toHaveBeenCalled();
  rerender(page(app));
  expect(matchTask).toHaveBeenCalledWith(row,app);
  expect(TaskDetailPanel.mock.calls[0]).toContainEqual({row,brand,application:app,brands:[brand]});
  const draft=()=>screen.getByLabelText<HTMLInputElement>('应用草稿');
  fireEvent.change(draft(),{target:{value:'任务一'}});
  const next={...row,execution_id:'exec-2',task_id:'task-2'};
  rerender(page(app,next));
  expect(draft().value).toBe('');
  fireEvent.change(draft(),{target:{value:'任务二'}});
  rerender(page({...app,revision:2},next));
  expect(draft().value).toBe('');
  rerender(page(denied,next));
  expect(screen.queryByLabelText('应用草稿')).toBeNull();
  expect(coreRequest).not.toHaveBeenCalled();
});

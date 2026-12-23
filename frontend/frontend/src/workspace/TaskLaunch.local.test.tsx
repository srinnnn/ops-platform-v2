import React from 'react';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {ApiError, coreAll, coreRequest} from '../api/core';
import {bioreApp, bioreBrand, draftTask} from '../api/p4';
import {TaskLaunchModal} from './TaskLaunch';

vi.hoisted(() => vi.stubEnv('MODE','local-biore'));
vi.mock('../api/core', async original => ({...await original<typeof import('../api/core')>(), coreAll:vi.fn(), coreRequest:vi.fn()}));
vi.mock('./BioreReview', () => ({default: ({employee,initialPlannedTime,preferredSheet,initialNotification,initialTaskName}:{employee:string;initialTaskName?:string;initialPlannedTime?:string|null;preferredSheet?:string;initialNotification?:unknown}) => <>
  <p>准备复查 · {employee}</p>
  <output aria-label="复查执行时间">{initialPlannedTime || '立即执行'}</output>
  <output aria-label="模板工作表">{preferredSheet || '未选择'}</output>
  <output aria-label="复查任务名称">{initialTaskName}</output>
  <output aria-label="复查通知设置">{JSON.stringify(initialNotification ?? null)}</output>
  <label>复查准备值<input/></label>
</>}));
const dialogPrototype = HTMLDialogElement.prototype;
const nativeDialogMethods = {
  showModal:Object.getOwnPropertyDescriptor(dialogPrototype,'showModal'),
  close:Object.getOwnPropertyDescriptor(dialogPrototype,'close'),
};
beforeEach(() => {
  Object.defineProperties(dialogPrototype,{
    showModal:{configurable:true,value(this:HTMLDialogElement){this.setAttribute('open','');}},
    close:{configurable:true,value(this:HTMLDialogElement){this.removeAttribute('open');}},
  });
  sessionStorage.clear();
  vi.mocked(coreAll).mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  for (const [name, descriptor] of Object.entries(nativeDialogMethods)) {
    if (descriptor) Object.defineProperty(dialogPrototype,name,descriptor);
    else Reflect.deleteProperty(dialogPrototype,name);
  }
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

const brand={brand_id:bioreBrand,name:'隔离测试品牌', status:'ACTIVE',revision:1, access_epoch:1};
const app={application_id:bioreApp,module_id:'P4',name:'测试复查',actions:['view','execute','file.upload'],active:true,revision:1};
const scope={brand_id:bioreBrand,application_id:bioreApp,module_id:'P4'};
const available={...scope,entry:'BIORE_REVIEW',reason:'AVAILABLE'};
const href='/workspace/create?'+new URLSearchParams({brand_id:bioreBrand,application_id:bioreApp,module:'P4'});

it('选定 BAPE 核价后不再要求重新选择品牌，其他工作台保留原提示',async()=>{
  const id='b3fcfcc319ba669fae2a92780cc62601',application='p4-bape-price-verification';
  const path='/workspace/create?'+new URLSearchParams({brand_id:id,application_id:application,module:'P4'});
  vi.mocked(coreRequest).mockResolvedValue({brand_id:id,application_id:application,module_id:'P4',entry:'P4_COLLECTOR_REVIEW',reason:'AVAILABLE'});
  render(<MemoryRouter initialEntries={[path]}><TaskLaunchModal brands={[{...brand,brand_id:id}]} brand={id}
    apps={[{...app,application_id:application}]} employee="fixture" onClose={vi.fn()}/></MemoryRouter>);
  expect(await screen.findByRole('dialog',{name:'BAPE 价格核验'})).toBeTruthy();
  expect(screen.queryByText(/选择品牌、业务工作台和应用/)).toBeNull();
});

it('opens the existing preparation from the unchanged Create Task button only after the matching Core reply',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(available);
  render(<MemoryRouter initialEntries={[href]}><TaskLaunchModal brands={[brand]} brand={bioreBrand}
    apps={[app]} employee="fixture" onClose={vi.fn()}/></MemoryRouter>);
  expect(screen.getByText(/选择品牌、业务工作台和应用/)).toBeTruthy();
  fireEvent.click(screen.getByRole('checkbox',{name:'通过飞书提醒我'}));
  fireEvent.change(screen.getByLabelText('任务名称'),{target:{value:'合成任务名称'}});
  const button=screen.getByRole('button',{name:'创建任务'}) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  await waitFor(()=>expect(button.disabled).toBe(false));
  expect(screen.queryByText('准备复查 · fixture')).toBeNull();
  fireEvent.click(button);
  expect(await screen.findByText('准备复查 · fixture')).toBeTruthy();
});

it('passes the workstation schedule to the existing review form and rejects a stale time', async()=>{
  vi.mocked(coreRequest).mockResolvedValue(available);
  render(<MemoryRouter initialEntries={[href]}><TaskLaunchModal brands={[brand]} brand={bioreBrand}
    apps={[app]} employee="fixture" onClose={vi.fn()}/></MemoryRouter>);
  fireEvent.click(screen.getByRole('checkbox',{name:'通过飞书提醒我'}));
  fireEvent.change(screen.getByLabelText('任务名称'),{target:{value:'合成任务名称'}});
  const button=screen.getByRole('button',{name:'创建任务'}) as HTMLButtonElement;
  await waitFor(()=>expect(button.disabled).toBe(false));
  fireEvent.click(screen.getByRole('radio',{name:'定时执行'}));
  const date=screen.getByLabelText('计划执行时间');
  fireEvent.change(date,{target:{value:'2000-01-01T12:00'}});
  expect(button.disabled).toBe(true);
  fireEvent.change(date,{target:{value:'2099-01-01T12:00'}});
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  expect((await screen.findByLabelText('复查执行时间')).textContent).toBe('2099-01-01T12:00');
});

it.each(['personal','company'])('passes the current authorized %s template preference to the review',async(scopeValue)=>{
  vi.mocked(coreRequest).mockResolvedValue(available);
  vi.mocked(coreAll).mockResolvedValue([{...scope,template_id:'test-template',scope:scopeValue,can_use:true,
    archived:false,name:'测试模板',description:'同一品牌',revision:1,preset:{sheet:'第二张'}}]);
  render(<MemoryRouter initialEntries={[href+'&template_id=test-template']}><TaskLaunchModal brands={[brand]} brand={bioreBrand}
    apps={[app]} employee="fixture" onClose={vi.fn()}/></MemoryRouter>);
  await waitFor(()=>{
    const select=screen.getByRole('combobox',{name:'使用模板（可选）'}) as HTMLSelectElement;
    expect(select.value).toBe('test-template');
  });
  fireEvent.click(screen.getByRole('checkbox',{name:'通过飞书提醒我'}));
  fireEvent.change(screen.getByLabelText('任务名称'),{target:{value:'合成任务名称'}});
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  expect((await screen.findByLabelText('模板工作表')).textContent).toBe('第二张');
});

it('rejects a preselected template with unapproved extra parameters',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(available);
  vi.mocked(coreAll).mockResolvedValue([{...scope,template_id:'test-template',scope:'company',can_use:true,
    archived:false,name:'测试模板',description:'同一品牌',revision:1,preset:{sheet:'第二张',token:'synthetic'}}]);
  render(<MemoryRouter initialEntries={[href+'&template_id=test-template']}><TaskLaunchModal brands={[brand]} brand={bioreBrand}
    apps={[app]} employee="fixture" onClose={vi.fn()}/></MemoryRouter>);
  expect(await screen.findByText('暂时无法读取该应用的模板。')).toBeTruthy();
  expect((screen.getByRole('button',{name:'创建任务'}) as HTMLButtonElement).disabled).toBe(true);
});

it('hides ongoing application access as soon as the authorization snapshot changes',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce(available).mockResolvedValue({...scope,entry:'',reason:'NO_EXECUTE_PERMISSION'});
  function dialog(snapshot:object){
    return <MemoryRouter initialEntries={[href+'&task_entry=biore']}><TaskLaunchModal brands={[brand]} brand={bioreBrand}
      apps={[app]} employee="fixture" accessSnapshot={snapshot} onClose={vi.fn()}/></MemoryRouter>;
  }
  const view=render(dialog({}));
  expect(await screen.findByText('准备复查 · fixture')).toBeTruthy();
  view.rerender(dialog({}));
  expect(screen.getByText('准备复查 · fixture').closest('[inert]')).not.toBeNull();
  expect((await screen.findByRole('button',{name:'创建任务'}) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByText('准备复查 · fixture')).toBeNull();
});

it('preserves the prepared form across an unchanged authorization refresh',async()=>{
  let confirm: (value: typeof available) => void = () => {throw Error('authorization request not started');};
  vi.mocked(coreRequest).mockResolvedValueOnce(available).mockImplementationOnce(() => new Promise(resolve => {
    confirm = resolve;
  }));
  function dialog(snapshot:object) {
    return <MemoryRouter initialEntries={[href+'&task_entry=biore']}><TaskLaunchModal brands={[brand]} brand={bioreBrand}
      apps={[app]} employee="fixture" accessSnapshot={snapshot} onClose={vi.fn()}/></MemoryRouter>;
  }
  const view=render(dialog({}));
  const input=await screen.findByRole('textbox',{name:'复查准备值'}) as HTMLInputElement;
  fireEvent.change(input,{target:{value:'已输入的映射'}});
  view.rerender(dialog({}));
  expect(input.closest('[inert]')).not.toBeNull();
  confirm(available);
  await waitFor(()=>expect(input.closest('[inert]')).toBeNull());
  expect(screen.getByRole('textbox',{name:'复查准备值'})).toBe(input);
  expect(input.value).toBe('已输入的映射');
});

it('does not open a deep link without the exact approved entry',async()=>{
  vi.mocked(coreRequest).mockResolvedValue({...available,entry:'https://example.invalid'});
  render(<MemoryRouter initialEntries={[href+'&task_entry=biore']}><TaskLaunchModal brands={[brand]} brand={bioreBrand}
    apps={[app]} employee="fixture" onClose={vi.fn()}/></MemoryRouter>);
  expect((await screen.findByRole('alert')).textContent).toContain('暂时无法核对应用状态');
  expect(screen.queryByText('准备复查 · fixture')).toBeNull();
  expect((screen.getByRole('button',{name:'创建任务'}) as HTMLButtonElement).disabled).toBe(true);
});

it('uses the pinned local desktop draft contract without changing the file identity',async()=>{
  const source={name:'synthetic.xlsx',size:128,sha256:'a'.repeat(64)};
  const fetch=vi.fn().mockResolvedValue(Response.json({task_id:'fixture-task',source}));
  vi.stubGlobal('fetch',fetch);
  await expect(draftTask(source,'fixture-request',new AbortController().signal)).resolves.toBe('fixture-task');
  const [url,options]=fetch.mock.calls[0];
  expect(url).toBe('/api/p4/v2/tasks/drafts');
  expect(JSON.parse(options.body)).toEqual({filename:source.name,size:source.size,sha256:source.sha256});
  expect(options.headers.get('Idempotency-Key')).toBe('fixture-request');
});

const recipientID='80000000-0000-4000-8000-000000000003';
function recipientTransport(path:string){
  return Promise.resolve(path.startsWith('/me/task-notification-self?')?
    {state:'AVAILABLE',items:[{recipient_id:recipientID,display_name:'合成个人'}],has_more:false}:available);
}
it('自动绑定本人并传递立即提醒设置，不伪造提醒时间',async()=>{
  vi.mocked(coreRequest).mockImplementation(recipientTransport as never);
  render(<MemoryRouter initialEntries={[href]}><TaskLaunchModal brands={[brand]} brand={bioreBrand}
    apps={[app]} employee="fixture" onClose={vi.fn()}/></MemoryRouter>);
  fireEvent.change(screen.getByLabelText('任务名称'),{target:{value:'合成任务名称'}});
  const button=screen.getByRole('button',{name:'创建任务'}) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  await waitFor(()=>expect(document.querySelector<HTMLInputElement>('[name="recipient_id"]')?.value).toBe(recipientID));
  await waitFor(()=>expect(button.disabled).toBe(false));
  fireEvent.click(button);
  expect((await screen.findByLabelText('复查通知设置')).textContent).toBe(JSON.stringify({enabled:true,kind:'person',recipient_id:recipientID}));
});
it('does not retain a recipient while an authorization snapshot is refreshed',async()=>{
  vi.mocked(coreRequest).mockImplementation(recipientTransport as never);
  function page(snapshot:object){return <MemoryRouter initialEntries={[href]}><TaskLaunchModal brands={[brand]}
    brand={bioreBrand} apps={[app]} employee="fixture" accessSnapshot={snapshot} onClose={vi.fn()}/></MemoryRouter>;}
  const view=render(page({}));
  await waitFor(()=>expect(document.querySelector<HTMLInputElement>('[name="recipient_id"]')?.value).toBe(recipientID));
  fireEvent.change(screen.getByLabelText('任务名称'),{target:{value:'合成任务名称'}});
  const button=screen.getByRole('button',{name:'创建任务'}) as HTMLButtonElement;
  await waitFor(()=>expect(button.disabled).toBe(false));
  view.rerender(page({}));
  expect(button.disabled).toBe(true);
});
it('blocks a stale custom reminder and preserves the exact scheduled choice',async()=>{
  vi.mocked(coreRequest).mockImplementation(recipientTransport as never);
  render(<MemoryRouter initialEntries={[href]}><TaskLaunchModal brands={[brand]} brand={bioreBrand}
    apps={[app]} employee="fixture" onClose={vi.fn()}/></MemoryRouter>);
  await waitFor(()=>expect(document.querySelector<HTMLInputElement>('[name="recipient_id"]')?.value).toBe(recipientID));
  fireEvent.click(screen.getByRole('radio',{name:'定时执行'}));
  fireEvent.change(screen.getByLabelText('计划执行时间'),{target:{value:'2099-01-01T12:00'}});
  fireEvent.change(screen.getByLabelText('提醒时间（自定义）'),{target:{value:'2099-01-01T12:01'}});
  fireEvent.change(screen.getByLabelText('任务名称'),{target:{value:'合成任务名称'}});
  const button=screen.getByRole('button',{name:'创建任务'}) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('提醒时间（自定义）'),{target:{value:'2099-01-01T11:55'}});
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  const expected={enabled:true,kind:'person',recipient_id:recipientID,remind_at:new Date('2099-01-01T11:55').toISOString()};
  expect((await screen.findByLabelText('复查通知设置')).textContent).toBe(JSON.stringify(expected));
});

it('refuses sensitive execution when the application has no server-side approval contract',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(available);
  render(<MemoryRouter initialEntries={[href]}><TaskLaunchModal brands={[brand]} brand={bioreBrand}
    apps={[app]} employee="fixture" onClose={vi.fn()}/></MemoryRouter>);
  fireEvent.click(screen.getByRole('checkbox',{name:'通过飞书提醒我'}));
  fireEvent.change(screen.getByLabelText('任务名称'),{target:{value:'合成任务名称'}});
  const button=screen.getByRole('button',{name:'创建任务'}) as HTMLButtonElement;
  await waitFor(()=>expect(button.disabled).toBe(false));
  fireEvent.click(screen.getByRole('checkbox',{name:'此任务包含敏感操作（如发布、正式配置变更）'}));
  expect(button.disabled).toBe(true);
  expect(screen.getByRole('alert').textContent).toContain('尚未接入敏感操作审批');
  fireEvent.click(button);
  expect(screen.queryByText('准备复查 · fixture')).toBeNull();
});

it('requires a meaningful task name and carries the trimmed value to the original preparation',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(available);
  render(<MemoryRouter initialEntries={[href]}><TaskLaunchModal brands={[brand]} brand={bioreBrand}
    apps={[app]} employee="fixture" onClose={vi.fn()}/></MemoryRouter>);
  fireEvent.click(screen.getByRole('checkbox',{name:'通过飞书提醒我'}));
  await screen.findByText(/复查准备页沿用/);
  const button=screen.getByRole('button',{name:'创建任务'}) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('任务名称'),{target:{value:'   '}});
  expect(button.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('任务名称'),{target:{value:'  核对资料  '}});
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  expect((await screen.findByLabelText('复查任务名称')).textContent).toBe('核对资料');
});

it('超管必须明确选择员工后才能创建任务并传递该员工的提醒设置',async()=>{
  vi.mocked(coreRequest).mockImplementation(((path:string)=>Promise.resolve(path.startsWith('/me/task-notification-employees?')?
    {state:'AVAILABLE',items:[{recipient_id:recipientID,display_name:'合成员工'}],has_more:false}:available)) as never);
  render(<MemoryRouter initialEntries={[href]}><TaskLaunchModal brands={[brand]} brand={bioreBrand}
    apps={[app]} employee="fixture" isSuperadmin onClose={vi.fn()}/></MemoryRouter>);
  fireEvent.change(screen.getByLabelText('任务名称'),{target:{value:'合成超管任务'}});
  await screen.findByLabelText('选择接收员工');
  const button=screen.getByRole('button',{name:'创建任务'}) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('选择接收员工'),{target:{value:'合成'}});
  const employee=await screen.findByRole('button',{name:'合成员工'});
  expect(button.disabled).toBe(true);
  fireEvent.click(employee);
  await waitFor(()=>expect(button.disabled).toBe(false));
  fireEvent.click(button);
  expect((await screen.findByLabelText('复查通知设置')).textContent).toBe(JSON.stringify({enabled:true,kind:'person',recipient_id:recipientID}));
});

it.each([503,'network'] as const)('原Biore准备重核%s仍按原规则清除，不沿用新三品牌保留策略',async failure=>{
  let phase='available';
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path.startsWith('/me/workbench-task-entry')){
      if(phase==='failure')throw failure==='network'?TypeError('synthetic offline'):new ApiError(503,'SERVICE_UNAVAILABLE');
      if(phase==='pending')return new Promise(()=>{});
      return available;
    }
    return {items:[],next_cursor:null} as never;
  });
  const page=(snapshot:object)=><MemoryRouter initialEntries={[href]}><TaskLaunchModal brands={[brand]} brand={bioreBrand} apps={[app]} employee="fixture" accessSnapshot={snapshot} onClose={vi.fn()}/></MemoryRouter>;
  const view=render(page({}));fireEvent.click(screen.getByRole('checkbox',{name:'通过飞书提醒我'}));fireEvent.change(screen.getByLabelText('任务名称'),{target:{value:'原Biore准备'}});
  const button=screen.getByRole('button',{name:'创建任务'}) as HTMLButtonElement;await waitFor(()=>expect(button.disabled).toBe(false));fireEvent.click(button);
  const input=await screen.findByLabelText('复查准备值');phase='failure';view.rerender(page({}));await screen.findByText('暂时无法核对应用状态。');expect(input.isConnected).toBe(false);
  phase='pending';fireEvent.click(screen.getByRole('button',{name:'重新核对'}));await waitFor(()=>expect(screen.queryByText('暂时无法核对应用状态。')).toBeNull());expect(screen.queryByLabelText('复查准备值')).toBeNull();
});

it('超管必须明确选择员工后才能创建任务并传递该员工的提醒设置',async()=>{
  vi.mocked(coreRequest).mockImplementation(((path:string)=>Promise.resolve(path.startsWith('/me/task-notification-employees?')?
    {state:'AVAILABLE',items:[{recipient_id:recipientID,display_name:'合成员工'}],has_more:false}:available)) as never);
  render(<MemoryRouter initialEntries={[href]}><TaskLaunchModal brands={[brand]} brand={bioreBrand}
    apps={[app]} employee="fixture" isSuperadmin onClose={vi.fn()}/></MemoryRouter>);
  fireEvent.change(screen.getByLabelText('任务名称'),{target:{value:'合成超管任务'}});
  await screen.findByLabelText('选择接收员工');
  const button=screen.getByRole('button',{name:'创建任务'}) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('选择接收员工'),{target:{value:'合成'}});
  const employee=await screen.findByRole('button',{name:'合成员工'});
  expect(button.disabled).toBe(true);
  fireEvent.click(employee);
  await waitFor(()=>expect(button.disabled).toBe(false));
  fireEvent.click(button);
  expect((await screen.findByLabelText('复查通知设置')).textContent).toBe(JSON.stringify({enabled:true,kind:'person',recipient_id:recipientID}));
});

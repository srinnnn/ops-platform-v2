import React from 'react';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {ApiError,coreAll,coreRequest} from '../api/core';
import {ValidationNotApplied,getPendingValidation,startValidationSubmission,resumeValidationSubmission,type ValidationSubmission} from '../api/platformValidationSubmission';
import TaskLaunch from './TaskLaunch';
vi.mock('../api/core',async load=>({...await load<typeof import('../api/core')>(),coreAll:vi.fn(),coreRequest:vi.fn()}));
vi.mock('../api/platformValidationSubmission',async original=>({...await original<typeof import('../api/platformValidationSubmission')>(),getPendingValidation:vi.fn(),startValidationSubmission:vi.fn(),resumeValidationSubmission:vi.fn()}));
const app={application_id:'platform-validation',module_id:'P1',name:'基础平台隔离验收',actions:['view','execute'],active:true,revision:1};
const brand={brand_id:'isolated-brand',name:'隔离验收',status:'ACTIVE',access_epoch:1,revision:1};
let stored:ValidationSubmission|null;
type LockCallback=(lock:object|null)=>Promise<boolean>;
const requestLock=vi.fn(async(_name:string,_options:LockOptions,run:LockCallback)=>run({}));
beforeEach(()=>{
 requestLock.mockImplementation(async(_name,_options,run)=>run({}));
 vi.stubGlobal('navigator',{locks:{request:requestLock}});
 stored=null;vi.mocked(coreAll).mockResolvedValue([]);
 vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/workbench-task-entry')?{brand_id:brand.brand_id,module_id:'P1',application_id:app.application_id,entry:'PLATFORM_VALIDATION',reason:'AVAILABLE'} as never:{items:[],next_cursor:null} as never);
 vi.mocked(getPendingValidation).mockImplementation(()=>stored);
 vi.mocked(startValidationSubmission).mockImplementation((actor,scope,body)=>stored={actor,brand:scope,task:{operationId:'10000000-0000-4000-8000-000000000001',idempotencyKey:'10000000-0000-4000-8000-000000000002',body:{...body,task_id:'original-task'}},taskAttempted:false} as ValidationSubmission);
});
afterEach(()=>{cleanup();vi.resetAllMocks();vi.unstubAllGlobals();});
async function open(close=vi.fn()){
 render(<MemoryRouter initialEntries={['/workspace/create?brand_id=isolated-brand&module=P1&application_id=platform-validation']}><TaskLaunch brand={brand.brand_id} apps={[app]} directory={{brands:[brand]}} employee="owner" onClose={close}/></MemoryRouter>);
 await screen.findByText('当前应用暂无可用模板。');
 fireEvent.change(screen.getByRole('textbox',{name:'任务名称'}),{target:{value:'隔离任务'}});
 fireEvent.click(screen.getByRole('checkbox',{name:'通过飞书提醒我'}));return close;
}
it('uses the confirmed modal for only the explicitly released validation application',async()=>{
 const close=await open();vi.mocked(resumeValidationSubmission).mockImplementation(async()=>{stored=null;return {execution_id:'exec'} as never;});
 fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
 await waitFor(()=>expect(close).toHaveBeenCalledOnce());
 expect(startValidationSubmission).toHaveBeenCalledWith('owner','isolated-brand',{display_name:'隔离任务',require_confirmation:false},undefined);
 expect(resumeValidationSubmission).toHaveBeenCalledOnce();
});
it('retains the original submission on uncertainty and only resumes it',async()=>{
 await open();vi.mocked(resumeValidationSubmission).mockRejectedValueOnce(new ApiError(202,'HTTP_202','','UNKNOWN'));
 fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
 const retry=await screen.findByRole('button',{name:'核对原任务'});
 expect((screen.getByRole('textbox',{name:'任务名称'}) as HTMLInputElement).disabled).toBe(true);
 const original=stored;
 vi.mocked(resumeValidationSubmission).mockResolvedValueOnce({execution_id:'exec'} as never);
 fireEvent.click(retry);await waitFor(()=>expect(resumeValidationSubmission).toHaveBeenCalledTimes(2));
 expect(startValidationSubmission).toHaveBeenCalledOnce();expect(vi.mocked(resumeValidationSubmission).mock.calls[1][2]).toBe(original);
});
it('unlocks corrections only after the helper has verified and resolved NOT_APPLIED',async()=>{
 await open();vi.mocked(resumeValidationSubmission).mockImplementation(async()=>{stored=null;throw new ValidationNotApplied();});
 fireEvent.click(screen.getByRole('button',{name:'创建任务'}));await screen.findByText('任务未创建，请调整后重新提交。');
 expect((screen.getByRole('textbox',{name:'任务名称'}) as HTMLInputElement).disabled).toBe(false);
 expect(screen.queryByRole('button',{name:'核对原任务'})).toBeNull();expect(startValidationSubmission).toHaveBeenCalledOnce();
});

function page(application=app, extra='', refreshing=false){
  const route='/workspace/create?brand_id='+brand.brand_id+'&module='+application.module_id+'&application_id='+application.application_id+extra;
  return <MemoryRouter initialEntries={[route]}><TaskLaunch brand={brand.brand_id} apps={[application]}
    directory={{brands:[brand],accessSnapshot:{},refreshing}} employee="owner" onClose={vi.fn()}/></MemoryRouter>;
}
function fill(){
  fireEvent.change(screen.getByRole('textbox',{name:'任务名称'}),{target:{value:'隔离任务'}});
  fireEvent.click(screen.getByRole('checkbox',{name:'通过飞书提醒我'}));
}
function expectBlocked(){
  const button=screen.getByRole('button',{name:'创建任务'}) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(startValidationSubmission).not.toHaveBeenCalled();
  expect(resumeValidationSubmission).not.toHaveBeenCalled();
}

it.each([
  {application:{...app,application_id:'another-app'}},
  {application:{...app,module_id:'P4'}},
  {application:{...app,revision:0}},
  {application:app,extra:'&task_entry=legacy'},
  {application:app,extra:'&application_id=another-app'},
  {application:app,reply:{entry:'SPECIAL_REVIEW'}},
  {application:app,reply:{brand_id:'other-scope'}},
  {application:app,reply:{module_id:'P3'}},
  {application:app,reply:{application_id:'other-app'}},
])('不允许旧入口、非公共应用或错范围的应答触发平台写入 %j',async({application,extra,reply})=>{
  vi.mocked(coreRequest).mockResolvedValue({brand_id:brand.brand_id,module_id:application.module_id,
    application_id:application.application_id,entry:'PLATFORM_VALIDATION',reason:'AVAILABLE',...reply});
  render(page(application,extra));
  await screen.findByText(/暂时无法核对应用状态/);
  fill();expectBlocked();
  expect(coreRequest).toHaveBeenCalledTimes(1);
  expect(coreAll).not.toHaveBeenCalled();
});

it.each([{actions:['view']},{actions:['execute']},{active:false},{promotion_live:true}])(
  '执行条件不满足时，即使旧链接指定了平台验收应用也不能写入 %j',overrides=>{
    render(page({...app,...overrides}));
    fill();expectBlocked();
    expect(coreRequest).not.toHaveBeenCalled();
    expect(coreAll).not.toHaveBeenCalled();
  });

it('刷新授权时停用创建，拒绝沿用过期授权，保留用户输入供重试',async()=>{
  const view=render(page());
  await screen.findByText('当前应用暂无可用模板。');
  fill();
  expect((screen.getByRole('button',{name:'创建任务'}) as HTMLButtonElement).disabled).toBe(false);
  view.rerender(page(app,'',true));
  expectBlocked();
  vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(403,'PERMISSION_DENIED'));
  view.rerender(page());
  await screen.findByText(/当前账号无权使用该应用/);
  expectBlocked();
  fireEvent.click(screen.getByRole('button',{name:'重新核对'}));
  await screen.findByText('当前应用暂无可用模板。');
  expect((screen.getByRole('textbox',{name:'任务名称'}) as HTMLInputElement).value).toBe('隔离任务');
  expect((screen.getByRole('button',{name:'创建任务'}) as HTMLButtonElement).disabled).toBe(false);
});

it('未识别的模板预设不会被忽略后创建任务',async()=>{
  vi.mocked(coreAll).mockResolvedValueOnce([{template_id:'saved',application_id:app.application_id,brand_id:brand.brand_id,
    name:'示例模板',description:'',scope:'personal',archived:false,can_use:true,module_id:'P1',revision:1,preset:{kind:'legacy'}}]);
  render(page(app,'&template_id=saved'));
  await screen.findByText(/暂时无法读取该应用的模板/);
  fill();expectBlocked();
});

function original():ValidationSubmission{
  return {actor:'owner',brand:brand.brand_id,taskAttempted:true,task:{
    operationId:'10000000-0000-4000-8000-000000000003',idempotencyKey:'10000000-0000-4000-8000-000000000004',
    body:{task_id:'existing-task',display_name:'上次的任务',require_confirmation:false}}};
}
async function openPending(){
  stored=original();
  const view=render(page());
  await screen.findByText('当前应用暂无可用模板。');
  expect((screen.getByRole('textbox',{name:'任务名称'}) as HTMLInputElement).value).toBe('上次的任务');
  return view;
}
function expectNoSubmission(){
  expect(startValidationSubmission).not.toHaveBeenCalled();
  expect(resumeValidationSubmission).not.toHaveBeenCalled();
}

it.each(['删除','替换','修改请求内容'])('另一窗口%s待核对任务后，旧窗口不得创建或接管',async change=>{
  const view=await openPending();
  const other=original();
  if(change==='替换')other.task.operationId='10000000-0000-4000-8000-000000000005';
  if(change==='修改请求内容')other.task.body.display_name='其他任务';
  stored=change==='删除'?null:other;
  view.rerender(page());
  await screen.findByText('当前应用暂无可用模板。');
  fireEvent.click(screen.getByRole('button',{name:'核对原任务'}));
  await screen.findByText(/任务记录已在其他窗口更改/);
  expect((screen.getByRole('button',{name:'核对原任务'}) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByRole('button',{name:'创建任务'})).toBeNull();
  expect((screen.getByRole('textbox',{name:'任务名称'}) as HTMLInputElement).value).toBe('上次的任务');
  expectNoSubmission();
});

it('新建任务获得独占权前其他窗口写入原单，拒绝接管或覆盖',async()=>{
  const close=await open();
  const other=original();
  requestLock.mockImplementationOnce(async(_name,_options,run)=>{stored=other;return run({});});
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  await screen.findByText(/任务记录已在其他窗口更改/);
  expect(stored).toBe(other);
  expect((screen.getByRole('textbox',{name:'任务名称'}) as HTMLInputElement).disabled).toBe(true);
  expectBlocked();
  expect(close).not.toHaveBeenCalled();
});

it.each(['不支持','正被占用','请求失败'])('跨窗口独占保护%s时保留原单，不尝试提交',async reason=>{
  await openPending();
  const previous=stored;
  if(reason==='不支持')vi.stubGlobal('navigator',{});
  if(reason==='正被占用')requestLock.mockImplementationOnce(async(_name,_options,run)=>run(null));
  if(reason==='请求失败')requestLock.mockRejectedValueOnce(new DOMException('not available'));
  fireEvent.click(screen.getByRole('button',{name:'核对原任务'}));
  await screen.findByText(/无法安全核对其他窗口|其他窗口正在提交或核对|无法核实原任务结果/);
  expect(stored).toBe(previous);
  expect(screen.getByRole('button',{name:'核对原任务'})).toBeTruthy();
  expect(screen.queryByRole('button',{name:'创建任务'})).toBeNull();
  expectNoSubmission();
});

it('新建与核对共用员工和品牌的独占锁，另一窗口同时提交被拒绝',async()=>{
  let held=false;
  requestLock.mockImplementation(async(_name,_options,run)=>{
    if(held)return run(null);
    held=true;
    try{return await run({});}finally{held=false;}
  });
  let finish!:()=>void;
  vi.mocked(resumeValidationSubmission).mockImplementationOnce(async()=>{
    await new Promise<void>(resolve=>{finish=resolve;});
    stored=null;return {execution_id:'verified'} as never;
  });
  const close=await open();
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  await waitFor(()=>expect(resumeValidationSubmission).toHaveBeenCalledOnce());
  render(page());
  const second=await screen.findByRole('button',{name:'核对原任务'});
  await waitFor(()=>expect((second as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(second);
  await screen.findByText(/其他窗口正在提交或核对/);
  expect(requestLock).toHaveBeenCalledTimes(2);
  for(const [name,options] of requestLock.mock.calls){
    expect(name).toBe('ops-platform-validation:owner:isolated-brand');
    expect(options).toEqual({mode:'exclusive',ifAvailable:true});
  }
  expect(startValidationSubmission).toHaveBeenCalledOnce();
  expect(resumeValidationSubmission).toHaveBeenCalledOnce();
  finish();
  await waitFor(()=>expect(close).toHaveBeenCalledOnce());
  expect(held).toBe(false);
});

it('同一原单重新读取为独立对象后仍可核对，不生成新请求',async()=>{
  await openPending();
  const previous=original();
  stored=previous;
  vi.mocked(resumeValidationSubmission).mockResolvedValueOnce({execution_id:'verified'} as never);
  fireEvent.click(screen.getByRole('button',{name:'核对原任务'}));
  await waitFor(()=>expect(resumeValidationSubmission).toHaveBeenCalledWith('owner',brand.brand_id,previous,expect.any(AbortSignal)));
  expect(startValidationSubmission).not.toHaveBeenCalled();
});

it('原单在核对失败期间消失，未得到未执行回执前不得再次创建',async()=>{
  await openPending();
  vi.mocked(resumeValidationSubmission).mockImplementationOnce(async()=>{stored=null;throw new ApiError(202,'HTTP_202','','UNKNOWN');});
  fireEvent.click(screen.getByRole('button',{name:'核对原任务'}));
  await screen.findByText(/任务记录已在其他窗口更改/);
  expect(screen.queryByRole('button',{name:'创建任务'})).toBeNull();
  expect(startValidationSubmission).not.toHaveBeenCalled();
  expect(resumeValidationSubmission).toHaveBeenCalledOnce();
});

it.each([false,true])('模板服务暂不可用时按是否选择模板决定能否新建 %s',async selected=>{
  vi.mocked(coreAll).mockRejectedValueOnce(new ApiError(503,'UNAVAILABLE'));
  render(page(app,selected?'&template_id=saved':''));
  await screen.findByText(/暂时无法读取该应用的模板/);
  fill();
  if(selected){expectBlocked();return;}
  vi.mocked(resumeValidationSubmission).mockResolvedValueOnce({execution_id:'verified'} as never);
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  await waitFor(()=>expect(resumeValidationSubmission).toHaveBeenCalledOnce());
  expect(startValidationSubmission).toHaveBeenCalledOnce();
});

it('相同提示文字没有未生效回执时不能解锁新建',async()=>{
  await open();
  vi.mocked(resumeValidationSubmission).mockImplementationOnce(async()=>{stored=null;throw new Error('任务未创建，请调整后重新提交。');});
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  await screen.findByText(/任务记录已在其他窗口更改/);
  expect((screen.getByRole('textbox',{name:'任务名称'}) as HTMLInputElement).disabled).toBe(true);
  expect(startValidationSubmission).toHaveBeenCalledOnce();
});

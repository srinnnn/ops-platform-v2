import React from 'react';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach,beforeEach, expect, it, vi} from 'vitest';
import {MemoryRouter} from 'react-router-dom';
import {ApiError, coreList, coreRequest} from '../api/core';
import WorkflowTemplates from './WorkflowTemplates';
import HomePreviews from './HomePreviews';

vi.mock('../api/core', async original => ({...await original<typeof import('../api/core')>(), coreList: vi.fn(), coreRequest: vi.fn()}));
beforeEach(()=>{
  localStorage.clear();vi.stubGlobal('navigator',{locks:{request:async(_name:string,_options:unknown,run:(lock:object)=>unknown)=>run({})}});
});
afterEach(() => {cleanup();vi.unstubAllGlobals();localStorage.clear(); vi.resetAllMocks();});

const app = {application_id: 'daily', module_id: 'P1', name: '日报采集', actions: ['view'], active: true, revision: 1};
const props = {employee:'fixture-owner',brand: 'brand', brands: [{brand_id:'brand',name:'品牌',status:'ACTIVE',access_epoch:1,revision:1}], apps: [app]};
const company = {can_use:true,template_id: 'company-1', scope: 'company', brand_id: 'brand', module_id:'P1', application_id: 'daily', name: '共享日报', description: '', archived:false, revision: 4};

it.each(['取消','关闭创建模板','Escape'])('创建模板在%s后不提交，重新进入不自动重复打开',async action=>{
  vi.mocked(coreList).mockResolvedValue({items:[],next_cursor:null});
  const first=render(<WorkflowTemplates {...props} admin={false}/>);
  await screen.findByText('当前范围没有工作流模板。');
  fillTemplate();
  const dialog=await screen.findByRole('dialog',{name:'创建个人模板'});
  if(action==='Escape')fireEvent(dialog,new Event('cancel',{cancelable:true}));else fireEvent.click(screen.getByRole('button',{name:action}));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(coreRequest).not.toHaveBeenCalled();
  first.unmount();
  render(<WorkflowTemplates {...props} admin={false}/>);
  await screen.findByText('当前范围没有工作流模板。');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each([null, {kind:'custom'}])('带预设的模板只读，管理员也不能当作普通模板使用或归档 %j',async preset=>{
  const custom={...company,template_id:'special',name:'专用模板',preset};
  vi.mocked(coreList).mockResolvedValue({items:[company,custom],next_cursor:null});
  const executable={...app,actions:['view','execute']};
  render(<MemoryRouter><WorkflowTemplates {...props} apps={[executable]} admin/></MemoryRouter>);
  expect(await screen.findByText('专用模板')).toBeTruthy();
  expect(screen.queryByRole('link',{name:'使用专用模板'})).toBeNull();
  expect(screen.queryByRole('button',{name:'归档专用模板'})).toBeNull();
  expect(screen.getByRole('link',{name:'使用共享日报'})).toBeTruthy();
  expect(screen.getByRole('button',{name:'归档共享日报'})).toBeTruthy();
  expect(coreRequest).not.toHaveBeenCalled();
});

it('首页只给当前品牌可执行的普通模板提供使用入口',async()=>{
  const custom={...company,template_id:'special',name:'专用模板',preset:{kind:'custom'}};
  const other={...company,template_id:'other',brand_id:'other',name:'其他模板'};
  vi.mocked(coreList).mockResolvedValue({items:[company,custom,other],next_cursor:null});
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[]});
  const executable={...app,actions:['view','execute']};
  render(<MemoryRouter><HomePreviews {...props} apps={[executable]}/></MemoryRouter>);
  const link=await screen.findByRole('link',{name:'使用模板'});
  expect(link.getAttribute('href')).toBe('/workspace/create?brand_id=brand&module=P1&application_id=daily&template_id=company-1');
  expect(screen.getByText('专用模板')).toBeTruthy();
  expect(screen.queryByText('其他模板')).toBeNull();
  expect(vi.mocked(coreRequest).mock.calls.some(([,options])=>options?.method==='POST')).toBe(false);
});

function fillTemplate() {
  Object.defineProperties(HTMLDialogElement.prototype,{
    showModal:{configurable:true,value:function(this:HTMLDialogElement){this.open=true;}},
    close:{configurable:true,value:function(this:HTMLDialogElement){this.open=false;}},
  });
  fireEvent.click(screen.getByRole('button',{name:'＋ 创建个人模板'}));
  fireEvent.change(screen.getByLabelText('业务工作台'),{target:{value:'P1'}});
  fireEvent.change(screen.getByRole('combobox', {name: '应用'}), {target: {value: 'daily'}});
  fireEvent.change(screen.getByRole('textbox', {name: '模板名称'}), {target: {value: '我的日报'}});
}

it('列表不展示跨品牌记录，管理员也不能归档其他范围的模板',async()=>{
  const other={...company,template_id:'other',brand_id:'other',name:'其他模板'};
  vi.mocked(coreList).mockResolvedValue({items:[company,other],next_cursor:null});
  render(<WorkflowTemplates {...props} brands={[...props.brands,{...props.brands[0],brand_id:'other'}]} admin/>);
  await screen.findByText('共享日报');
  expect(screen.queryByText('其他模板')).toBeNull();
  expect(screen.queryByRole('button',{name:'归档其他模板'})).toBeNull();
  expect(coreRequest).not.toHaveBeenCalled();
});

it('员工保存个人模板后从 Core 回读结果，不能发布或归档公司模板', async () => {
  vi.mocked(coreList).mockResolvedValueOnce({items: [company], next_cursor: null})
    .mockResolvedValueOnce({items: [{...company, template_id: 'personal-1', scope: 'personal', name: '我的日报'}, company], next_cursor: null});
  vi.mocked(coreRequest).mockResolvedValueOnce({template_id:'personal-1'}).mockResolvedValueOnce({status:'FOUND',template:{...company,template_id:'personal-1',scope:'personal',name:'我的日报'}});
  render(<WorkflowTemplates {...props} admin={false}/>);
  await screen.findByText('共享日报');
  expect(screen.queryByRole('combobox', {name: '模板范围'})).toBeNull();
  expect(screen.queryByRole('button', {name: '归档共享日报'})).toBeNull();
  expect(screen.queryByRole('link', {name: '使用共享日报'})).toBeNull();
  fillTemplate();
  fireEvent.click(screen.getByRole('button', {name: '保存个人模板'}));
  expect(await screen.findByText('我的日报')).toBeTruthy();
  expect(coreRequest).toHaveBeenCalledWith('/me/workflow-templates', {
    method: 'POST', idempotencyKey: expect.any(String),
    body: {brand_id: 'brand', application_id: 'daily', name: '我的日报', description: '', scope: 'personal'},signal:expect.any(AbortSignal),
  });
});

it('用模板带入真实品牌、工作台、应用和编号，通过创建入口重新核对',async()=>{
  vi.mocked(coreList).mockResolvedValueOnce({items:[company],next_cursor:null});
  const executable={...app,actions:['view','execute']};
  render(<MemoryRouter><WorkflowTemplates {...props} apps={[executable]} admin={false}/></MemoryRouter>);
  expect((await screen.findByRole('link',{name:'使用共享日报'})).getAttribute('href'))
    .toBe('/workspace/create?brand_id=brand&module=P1&application_id=daily&template_id=company-1');
  expect(coreRequest).not.toHaveBeenCalled();
});

it('管理员发布与归档使用真实范围及版本，失败确认前不会自动重发', async () => {
  vi.mocked(coreList).mockResolvedValueOnce({items: [], next_cursor: null})
    .mockResolvedValueOnce({items: [company], next_cursor: null})
    .mockResolvedValueOnce({items: [], next_cursor: null});
  vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(0, 'NETWORK_UNAVAILABLE', '', 'UNKNOWN'))
    .mockResolvedValueOnce({status:'FOUND',template:company}).mockResolvedValueOnce({template_id: 'company-1', archived: true, revision: 5})
    .mockResolvedValueOnce({...company,archived:true,revision:5});
  render(<WorkflowTemplates {...props} admin/>);
  await screen.findByText('当前范围没有工作流模板。');
  fillTemplate();
  fireEvent.change(screen.getByRole('textbox',{name:'模板名称'}),{target:{value:'共享日报'}});
  fireEvent.change(screen.getByRole('combobox', {name: '模板范围'}), {target: {value: 'company'}});
  const publish = screen.getByRole('button', {name: '发布公司模板'});
  fireEvent.click(publish);
  expect((await screen.findByRole('alert')).textContent).toContain('操作结果未知');
  expect(coreRequest).toHaveBeenCalledTimes(1);
  fireEvent.click(publish);
  expect(coreRequest).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button',{name:'核对原模板'}));
  const archive = await screen.findByRole('button', {name: '归档共享日报'});
  expect(vi.mocked(coreRequest).mock.calls[1][0]).toMatch(/^\/me\/workflow-template-submissions\//);
  expect(vi.mocked(coreRequest).mock.calls.filter(([,options])=>options?.method==='POST')).toHaveLength(1);
  await waitFor(() => expect((archive as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(archive);
  await screen.findByText('模板已归档。');
  expect(await screen.findByText('当前范围没有工作流模板。')).toBeTruthy();
  expect(coreRequest).toHaveBeenCalledWith('/me/workflow-templates/company-1/archives', {
    method: 'POST', body: {expected_revision: 4}, idempotencyKey: expect.any(String),signal:expect.any(AbortSignal),
  });
  expect(coreRequest).toHaveBeenLastCalledWith('/me/workflow-templates/company-1',{signal:expect.any(AbortSignal)});
});

it('全部品牌定时重读后，保留可查看的模板并移除已经撤销的使用入口',async()=>{
  const brands=[{brand_id:'brand',name:'品牌',status:'ACTIVE',access_epoch:1,revision:1}];
  const view=(apps:typeof props.apps)=><MemoryRouter><WorkflowTemplates employee="fixture-owner" brand="" brands={brands} apps={apps} admin={false}/></MemoryRouter>;
  vi.mocked(coreList).mockResolvedValueOnce({items:[company],next_cursor:null})
    .mockResolvedValueOnce({items:[{...company,can_use:false}],next_cursor:null});
  const page=render(view([]));
  await screen.findByRole('link',{name:'使用共享日报'});
  page.rerender(view([]));
  await screen.findByText('共享日报');
  expect(screen.queryByRole('link',{name:'使用共享日报'})).toBeNull();
});

it('从全部品牌创建，品牌切换清除上一品牌的应用，取消不写入',async()=>{
  Object.defineProperties(HTMLDialogElement.prototype,{
    showModal:{configurable:true,value:function(this:HTMLDialogElement){this.open=true;}},
    close:{configurable:true,value:function(this:HTMLDialogElement){this.open=false;}},
  });
  const brands=['a','b'].map(id=>({brand_id:id,name:id,status:'ACTIVE',access_epoch:1,revision:1}));
  vi.mocked(coreList).mockResolvedValue({items:[],next_cursor:null});
  const readApps=vi.fn(async(id:string)=>[{...app,application_id:'app-'+id,module_id:id==='a'?'P1':'P2'}]);
  render(<WorkflowTemplates employee="fixture-owner" brand="" brands={brands} apps={[]} admin={false} readApps={readApps}/>);
  const opener=screen.getByRole('button',{name:'＋ 创建个人模板'});
  fireEvent.click(opener);
  fireEvent.change(screen.getByLabelText('默认品牌'),{target:{value:'a'}});
  await screen.findByRole('option',{name:'P1 数据工作台'});
  fireEvent.change(screen.getByLabelText('业务工作台'),{target:{value:'P1'}});
  fireEvent.change(screen.getByLabelText('应用'),{target:{value:'app-a'}});
  fireEvent.change(screen.getByLabelText('默认品牌'),{target:{value:'b'}});
  await screen.findByRole('option',{name:'P2 素材工作台'});
  expect((screen.getByLabelText('应用') as HTMLSelectElement).value).toBe('');
  expect(screen.queryByRole('option',{name:'P1 数据工作台'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'取消'}));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(coreRequest).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(opener);
});

it('按确认版范围切换模板，并沿用 Core 查询及当前品牌', async () => {
  vi.mocked(coreList).mockResolvedValue({items:[],next_cursor:null});
  render(<WorkflowTemplates {...props} admin={false}/>);
  const heading = screen.getByRole('heading', {name:'我的工作流',level:1});
  expect(heading.closest('.dw-page-head')?.textContent).toContain('创建个人模板');
  expect(screen.getByRole('heading', {name:'可用模板',level:2})).toBeTruthy();

  const all = screen.getByRole('button', {name:'全部模板'});
  const mine = screen.getByRole('button', {name:'我的模板'});
  const company = screen.getByRole('button', {name:'公司公共模板'});
  expect(all.getAttribute('aria-pressed')).toBe('true');
  await waitFor(() => expect(coreList).toHaveBeenLastCalledWith('/me/workflow-templates?brand_id=brand',expect.any(AbortSignal)));
  fireEvent.click(mine);
  expect(mine.getAttribute('aria-pressed')).toBe('true');
  await waitFor(() => expect(coreList).toHaveBeenLastCalledWith('/me/workflow-templates?brand_id=brand&scope=personal',expect.any(AbortSignal)));
  fireEvent.click(company);
  expect(company.getAttribute('aria-pressed')).toBe('true');
  await waitFor(() => expect(coreList).toHaveBeenLastCalledWith('/me/workflow-templates?brand_id=brand&scope=company',expect.any(AbortSignal)));
  fireEvent.click(all);
  await waitFor(() => expect(coreList).toHaveBeenLastCalledWith('/me/workflow-templates?brand_id=brand',expect.any(AbortSignal)));
  expect(coreRequest).not.toHaveBeenCalled();
});

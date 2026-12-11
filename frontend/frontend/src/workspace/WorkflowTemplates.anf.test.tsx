import React from 'react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {coreList} from '../api/core';
import {pendingWorkflowTemplate,submitWorkflowTemplate,pendingTemplateArchive,archiveWorkflowTemplate} from '../api/workflowTemplateSubmission';
import WorkflowTemplates from './WorkflowTemplates';
import type {AnfTemplateDraft} from './workflowTemplate';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreList:vi.fn()}));
vi.mock('../api/workflowTemplateSubmission',()=>({pendingWorkflowTemplate:vi.fn(),submitWorkflowTemplate:vi.fn(),pendingTemplateArchive:vi.fn(),archiveWorkflowTemplate:vi.fn()}));
const brand='e4df136a99874a164cf5910e8f8921c9';
const application='p4-anf-hco-review';
const preset={kind:'af-hco-review' as const,schema_version:1 as const,
  parameters:{activity_id:'P123',sheets:['today'],filters:[],product_source:'DATA_QUERY' as const},column_headers:[]};
const draft:AnfTemplateDraft={employee_id:'fixture-owner',brand_id:brand,application_id:application,name:'已核对的活动复查',preset};
const props={employee:'fixture-owner',brand,brands:[{brand_id:brand,name:'AF',status:'ACTIVE',access_epoch:1,revision:1}],
  apps:[{application_id:application,module_id:'P4',name:'活动复查',active:true,actions:['view','execute','file.upload'],revision:1}],admin:false};
const template={template_id:'template-af',scope:'personal' as const,brand_id:brand,module_id:'P4',application_id:application,
  name:draft.name,description:'',archived:false,can_use:true,revision:1,preset};
beforeEach(()=>{
  localStorage.clear();
  vi.mocked(coreList).mockResolvedValue({items:[],next_cursor:null});
  vi.mocked(pendingWorkflowTemplate).mockReturnValue(null);
  vi.mocked(pendingTemplateArchive).mockReturnValue(null);
  vi.mocked(submitWorkflowTemplate).mockResolvedValue(template);
  Object.defineProperties(HTMLDialogElement.prototype,{
    showModal:{configurable:true,value:function(this:HTMLDialogElement){this.open=true;}},
    close:{configurable:true,value:function(this:HTMLDialogElement){this.open=false;}},
  });
});
afterEach(()=>{cleanup();vi.resetAllMocks();});

it('AF准备草稿带入完整参数，保存核实后才消费原草稿',async()=>{
  const consumed=vi.fn();
  render(<MemoryRouter><WorkflowTemplates {...props} draft={draft} onDraftConsumed={consumed}/></MemoryRouter>);
  expect(await screen.findByDisplayValue(draft.name)).toBeTruthy();
  expect(consumed).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'保存个人模板'}));
  await screen.findByText('个人模板已保存。');
  expect(submitWorkflowTemplate).toHaveBeenCalledWith('fixture-owner',{
    brand_id:brand,application_id:application,name:draft.name,description:'',scope:'personal',preset,
  },expect.any(AbortSignal));
  expect(consumed).toHaveBeenCalledWith(draft);
});

it('另一员工的AF草稿不能打开保存入口或提交',async()=>{
  render(<MemoryRouter><WorkflowTemplates {...props} draft={{...draft,employee_id:'another-owner'}}/></MemoryRouter>);
  expect(await screen.findByText('原模板配置与当前员工或品牌不符。')).toBeTruthy();
  expect(screen.queryByRole('button',{name:'保存个人模板'})).toBeNull();
  expect(submitWorkflowTemplate).not.toHaveBeenCalled();
});

it('手动选AF应用但没有已核原表配置时不允许保存空模板',async()=>{
  render(<MemoryRouter><WorkflowTemplates {...props}/></MemoryRouter>);
  fireEvent.click(screen.getByRole('button',{name:'＋ 创建个人模板'}));
  fireEvent.change(screen.getByLabelText('业务工作台'),{target:{value:'P4'}});
  fireEvent.change(screen.getByLabelText('应用'),{target:{value:application}});
  fireEvent.change(screen.getByLabelText('模板名称'),{target:{value:'未核原表'}});
  expect(screen.getByRole('button',{name:'保存个人模板'}).hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('link',{name:'复查准备'}).getAttribute('href')).toContain(application);
  expect(submitWorkflowTemplate).not.toHaveBeenCalled();
});

it('AF保存未知不消费草稿，恢复沿同一原记录和原参数核对',async()=>{
  const body={brand_id:brand,application_id:application,name:draft.name,description:'',scope:'personal' as const,preset};
  let pending:ReturnType<typeof pendingWorkflowTemplate>=null;
  vi.mocked(pendingWorkflowTemplate).mockImplementation(()=>pending);
  vi.mocked(submitWorkflowTemplate).mockImplementationOnce(async()=>{
    pending={version:1,actor:'fixture-owner',key:crypto.randomUUID(),body,attempted:true};
    throw Error('原模板结果待核实');
  }).mockImplementationOnce(async()=>{pending=null;return template;});
  const consumed=vi.fn();
  render(<MemoryRouter><WorkflowTemplates {...props} draft={draft} onDraftConsumed={consumed}/></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button',{name:'保存个人模板'}));
  await screen.findByText('原模板结果待核实');
  expect(consumed).not.toHaveBeenCalled();
  expect(screen.getByRole('button',{name:'保存个人模板'}).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'核对原模板'}));
  await waitFor(()=>expect(consumed).toHaveBeenCalledWith(draft));
  expect(submitWorkflowTemplate).toHaveBeenCalledTimes(2);
  expect(vi.mocked(submitWorkflowTemplate).mock.calls[1][1]).toEqual(body);
});

it('AF模板归档使用原模板版本的持久回执路径',async()=>{
  vi.mocked(coreList).mockResolvedValue({items:[template],next_cursor:null});
  render(<MemoryRouter><WorkflowTemplates {...props}/></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button',{name:`归档${draft.name}`}));
  await screen.findByText('模板已归档。');
  expect(archiveWorkflowTemplate).toHaveBeenCalledWith('fixture-owner',template,expect.any(AbortSignal));
});

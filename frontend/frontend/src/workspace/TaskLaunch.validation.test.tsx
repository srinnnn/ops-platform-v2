import React from 'react';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {ApiError,coreAll,coreRequest} from '../api/core';
import {getPendingValidation,startValidationSubmission,resumeValidationSubmission,type ValidationSubmission} from '../api/platformValidationSubmission';
import TaskLaunch from './TaskLaunch';
vi.mock('../api/core',async load=>({...await load<typeof import('../api/core')>(),coreAll:vi.fn(),coreRequest:vi.fn()}));
vi.mock('../api/platformValidationSubmission',()=>({getPendingValidation:vi.fn(),startValidationSubmission:vi.fn(),resumeValidationSubmission:vi.fn()}));
const app={application_id:'platform-validation',module_id:'P1',name:'基础平台隔离验收',actions:['view','execute'],active:true,revision:1};
const brand={brand_id:'isolated-brand',name:'隔离验收',status:'ACTIVE',access_epoch:1,revision:1};
let stored:ValidationSubmission|null;
beforeEach(()=>{
 stored=null;vi.mocked(coreAll).mockResolvedValue([]);
 vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/workbench-task-entry')?{brand_id:brand.brand_id,module_id:'P1',application_id:app.application_id,entry:'PLATFORM_VALIDATION',reason:'AVAILABLE'} as never:{items:[],next_cursor:null} as never);
 vi.mocked(getPendingValidation).mockImplementation(()=>stored);
 vi.mocked(startValidationSubmission).mockImplementation((actor,scope,body)=>stored={actor,brand:scope,task:{operationId:'10000000-0000-4000-8000-000000000001',idempotencyKey:'10000000-0000-4000-8000-000000000002',body:{...body,task_id:'original-task'}},taskAttempted:false} as ValidationSubmission);
});
afterEach(()=>{cleanup();vi.resetAllMocks();});
async function open(close=vi.fn()){
 render(<MemoryRouter initialEntries={['/workspace/create?brand_id=isolated-brand&module=P1&application_id=platform-validation']}><TaskLaunch brand={brand.brand_id} apps={[app]} directory={{brands:[brand]}} employee="owner" onClose={close}/></MemoryRouter>);
 await screen.findByText('当前应用暂无可用模板。');
 fireEvent.change(screen.getByRole('textbox',{name:'任务名称'}),{target:{value:'隔离任务'}});
 fireEvent.click(screen.getByRole('checkbox',{name:'通过飞书发送执行提醒和需要人工介入的通知'}));return close;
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
 await open();vi.mocked(resumeValidationSubmission).mockImplementation(async()=>{stored=null;throw new Error('任务未创建，请调整后重新提交。');});
 fireEvent.click(screen.getByRole('button',{name:'创建任务'}));await screen.findByText('任务未创建，请调整后重新提交。');
 expect((screen.getByRole('textbox',{name:'任务名称'}) as HTMLInputElement).disabled).toBe(false);
 expect(screen.queryByRole('button',{name:'核对原任务'})).toBeNull();expect(startValidationSubmission).toHaveBeenCalledOnce();
});

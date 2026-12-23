import React from 'react';
import {cleanup,render,screen} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import EmployeeTaskDetail from './EmployeeTaskDetail';
import {coreRequest} from '../api/core';

vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'owner',revision:1,is_superadmin:false}})}));
vi.mock('../api/core', async importOriginal=>({
  ...await importOriginal<typeof import('../api/core')>(), coreAll:vi.fn(), coreRequest:vi.fn(),
}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
if(!HTMLDialogElement.prototype.showModal){
  HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  HTMLDialogElement.prototype.close=function(){this.open=false;};
}

const row = {execution_id:'exec-1',task_id:'task-1',brand_id:'brand-a',application_id:'daily',
  state:'EXECUTION_COMPLETED',created_at:'2026-12-01T00:00:00Z'};
const detail = {...row,module_id:'P1',source_state:'NOT_CONNECTED',business_state:'UNKNOWN',
  evidence_ref:null,error_code:null,receipt:null};
const brand={brand_id:row.brand_id,name:'所属品牌',status:'ACTIVE',access_epoch:1,revision:1};
const app={application_id:row.application_id,name:'日报',module_id:'P1',active:true,revision:1,actions:['view']};
function open(response: typeof detail | Record<string,unknown>) {
  vi.mocked(coreRequest).mockResolvedValue(response);
  render(<EmployeeTaskDetail row={row} brands={[brand]} apps={[app]}/>);
}
it.each([false,true])('inactive or ungranted applications cannot load a task, active=%s',active=>{
  render(<EmployeeTaskDetail row={row} brands={[brand]} apps={[{...app,active,actions:active?[]:['view']}]}/>);
  expect(screen.getByText('当前账号无权查看此任务。')).toBeTruthy();
  expect(coreRequest).not.toHaveBeenCalled();
});
it('keeps completed dispatch separate from unverified business outcome',async()=>{
  open(detail);
  expect(await screen.findByText('待核实')).toBeTruthy();
  expect(screen.getByText('执行完成')).toBeTruthy();
  expect(screen.queryByText('回执编号')).toBeNull();
});
it.each([
  {...detail,execution_id:'exec-2'}, {...detail,brand_id:'brand-b'},
  {...detail,business_state:'COMPLETED',source_state:'AVAILABLE'},
])('rejects mismatched or unsubstantiated results',async(response)=>{
  open(response);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('执行完成')).toBeNull();
});
it('shows the explicit evidence and bound receipt for a verified failure',async()=>{
  open({...detail,business_state:'FAILED',source_state:'AVAILABLE',evidence_ref:'proof-01',
    receipt:{operation_id:'operation-19',state:'COMMITTED'}});
  expect(await screen.findByText('失败')).toBeTruthy();
  expect(screen.getByText('proof-01')).toBeTruthy();
  expect(screen.getByText('operation-19')).toBeTruthy();
});

it('shows a saved display name and preserves both task and execution identities',async()=>{
  open({...detail,display_name:'核对今日商品资料'});
  expect(await screen.findByText('核对今日商品资料')).toBeTruthy();
  expect(screen.getByText('task-1')).toBeTruthy();
  expect(screen.getByText('exec-1')).toBeTruthy();
});
it('rejects a malformed name rather than rendering an invalid object',async()=>{
  open({...detail,display_name:{unexpected:'field'}});
  expect(await screen.findByRole('alert')).toBeTruthy();
});

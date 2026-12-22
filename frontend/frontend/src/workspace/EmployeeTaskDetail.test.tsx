import React from 'react';
import {MemoryRouter} from 'react-router-dom';
import {cleanup,fireEvent,render,screen,within} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import EmployeeTaskDetail from './EmployeeTaskDetail';
import PlatformDispatches from './PlatformDispatches';
import {coreAll,coreRequest} from '../api/core';
import {browserRegistration} from '../api/anfBrowserJobs';

vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'owner',revision:1,is_superadmin:false}})}));
vi.mock('../api/anfBrowserJobs',()=>({browserRegistration:vi.fn()}));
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
function open(response: typeof detail | Record<string,unknown>) {
  vi.mocked(coreRequest).mockResolvedValue(response);
  render(<EmployeeTaskDetail row={row} brands={[]} apps={[]}/>);
}
it('正式浏览器复查保留等待登录状态且不提供员工机授权或解锁',async()=>{
  const original={...detail,module_id:'P4',application_id:'p4-anf-hco-review',brand_id:'e4df136a99874a164cf5910e8f8921c9',state:'QUEUED'};
  vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/review-collections/')?
    {...original,employee_id:'owner',revision:1,review_outcome:'UNKNOWN',state:'WAITING_FOR_USER',execution_device:'browser',
      collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'}}:original);
  const app={application_id:original.application_id,module_id:'P4',name:'活动复查',actions:['view','execute'],active:true,revision:1};
  render(<MemoryRouter><EmployeeTaskDetail row={original} brands={[]} apps={[app]}/></MemoryRouter>);
  await screen.findByText(/Pioneer 工作台完成登录/);
  expect(screen.queryByText(/员工机|核实店铺和电脑状态|核实执行授权/)).toBeNull();
  expect(browserRegistration).not.toHaveBeenCalled();
});
it.each(['missing','failed','registered'])('浏览器派发详情只在原任务登记成功后才提示等接单 %s',async result=>{
  const original={...detail,module_id:'P4',application_id:'p4-anf-hco-review',brand_id:'ac21743329a6a4f80f7be4438c19c5ef',state:'QUEUED'};
  vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/review-collections/')?
    {...original,employee_id:'owner',revision:1,review_outcome:'UNKNOWN',execution_device:'browser',
      collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'}}:original);
  if(result==='failed')vi.mocked(browserRegistration).mockRejectedValue(Error());
  else vi.mocked(browserRegistration).mockResolvedValue(result==='missing'?'missing':'registered');
  const app={application_id:original.application_id,module_id:'P4',name:'活动复查',actions:['view','execute'],active:true,revision:1};
  render(<MemoryRouter><EmployeeTaskDetail row={original} brands={[]} apps={[app]}/></MemoryRouter>);
  await screen.findByText(result==='missing'?/插件尚未登记.*核对自动执行登记/:result==='failed'?/暂时无法确认插件是否已登记/:/等待浏览器插件接单/);
  expect(screen.queryByText('待执行')).toBeNull();
  expect(browserRegistration).toHaveBeenCalledTimes(1);
  expect(browserRegistration).toHaveBeenCalledWith({brand_id:original.brand_id,task_id:row.task_id,execution_id:row.execution_id},expect.any(AbortSignal));
  if(result!=='registered')expect(screen.queryByText(/排队中|等待浏览器插件接单|员工机/)).toBeNull();
});
it.each(['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef'])('全部品牌查看详情会核实该品牌权限，执行状态与列表一致 %s',async brand_id=>{
  const original={...detail,module_id:'P4',application_id:'p4-anf-hco-review',brand_id,state:'QUEUED'};
  const app={application_id:original.application_id,module_id:'P4',name:'活动复查',actions:['view','execute'],active:true,revision:1};
  vi.mocked(coreAll).mockResolvedValue([app]);
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path.startsWith('/me/platform-tasks?'))return {source:'core_executions',items:[original],next_cursor:''};
    if(path==='/me/permissions?brand_id='+brand_id)return {brand_id,employee_id:'owner',authorization_revision:1,
      permissions:[{application_id:app.application_id,module_id:'P4',action:'view'}]};
    if(path.startsWith('/me/review-collections/'))return {...original,employee_id:'owner',revision:1,review_outcome:'UNKNOWN',
      execution_device:'browser',collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'}};
    throw Error('unexpected request');
  });
  vi.mocked(browserRegistration).mockResolvedValue('missing');
  const brands=[{brand_id,name:'测试品牌',status:'ACTIVE',access_epoch:1,revision:1}];
  render(<MemoryRouter><PlatformDispatches brand="" brands={brands} apps={[]} searchable/></MemoryRouter>);
  await screen.findByText('插件待登记');
  expect(coreAll).not.toHaveBeenCalled();
  vi.mocked(browserRegistration).mockClear();
  fireEvent.click(screen.getByRole('button',{name:'查看详情'}));
  const drawer=within(await screen.findByRole('dialog'));
  const notice=await drawer.findByText(/插件尚未登记.*核对自动执行登记/);
  expect(drawer.getByText('执行状态').nextElementSibling).toBe(notice.closest('dd'));
  expect(drawer.queryByText(/无权查看|待执行|排队中|等待浏览器插件接单|员工机/)).toBeNull();
  expect(browserRegistration).toHaveBeenCalledTimes(1);
  expect(coreAll).toHaveBeenCalledWith('/applications?brand_id='+brand_id,expect.any(AbortSignal));
  expect(coreRequest).toHaveBeenCalledWith('/me/permissions?brand_id='+brand_id,{signal:expect.any(AbortSignal)});
});
it('员工从 AF 原派发详情查看已过期的自动授权，并按原执行核实店铺占用',async()=>{
  const original={...detail,module_id:'P4',application_id:'p4-anf-hco-review',brand_id:'e4df136a99874a164cf5910e8f8921c9',state:'QUEUED'};
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path.startsWith('/me/review-collections/'))return {...original,employee_id:'owner',revision:1,review_outcome:'UNKNOWN',
      collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'},start_status:'EXPIRED'};
    if(path.startsWith('/automation/review-recovery/'))return {...original,shop_id:'af-shop',revision:5,
      store_held:false,device_status:'OFFLINE',device_suffix:'013456',closure_received:false,last_heartbeat_at:null,can_unlock:false,can_cancel:true,recovery_mode:'NONE'};
    return original;
  });
  const app={application_id:original.application_id,module_id:'P4',name:'活动复查',actions:['view','execute'],active:true,revision:1};
  render(<MemoryRouter><EmployeeTaskDetail row={original} brands={[]} apps={[app]}/></MemoryRouter>);
  await screen.findByText(/本次执行授权已过期/);
  expect(screen.queryByText('排队中')).toBeNull();
  fireEvent.click(screen.getByText('核实店铺和电脑状态'));
  await screen.findByText(/af-shop/);
  expect(screen.queryByText('强制解锁')).toBeNull();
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

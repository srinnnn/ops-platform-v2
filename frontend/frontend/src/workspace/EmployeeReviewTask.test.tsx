import React from 'react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {cleanup,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import EmployeeReviewTask from './EmployeeReviewTask';
import {browserRegistration} from '../api/anfBrowserJobs';
import {readReviewCollection,type ReviewCollection} from '../api/reviewCollections';
import {openOperations,getOperation,listOperations} from '../api/operations';
import {coreAll,coreRequest,ApiError} from '../api/core';
import {readTaskNotification} from '../api/taskNotifications';
import {findAnfSubmissionForTask} from '../api/anfReviewSubmission';
import {readAnfTaskMetadata} from '../api/anfReviewMetadata';
import {reviewResultFixture} from '../test/reviewResultFixture';
const user=vi.hoisted(()=>({employee_id:'fixture-owner',revision:1,is_superadmin:false}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user})}));
vi.mock('../api/reviewCollections',async original=>({...await original<typeof import('../api/reviewCollections')>(),readReviewCollection:vi.fn()}));
vi.mock('../api/operations',async original=>({...await original<typeof import('../api/operations')>(),openOperations:vi.fn(),getOperation:vi.fn(),listOperations:vi.fn()}));
vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreAll:vi.fn(),coreRequest:vi.fn()}));
vi.mock('../api/taskNotifications',()=>({readTaskNotification:vi.fn()}));
vi.mock('../api/anfReviewSubmission',()=>({findAnfSubmissionForTask:vi.fn()}));
vi.mock('../api/anfReviewMetadata',()=>({readAnfTaskMetadata:vi.fn()}));
vi.mock('../api/anfBrowserJobs',()=>({browserRegistration:vi.fn()}));
vi.mock('./TaskNotificationHistory',()=>({default:()=>null}));
vi.mock('./ReviewCollectionFiles',()=>({default:()=>null}));
const brand='e4df136a99874a164cf5910e8f8921c9';
const row={execution_id:'fixture-execution',task_id:'fixture-task',brand_id:brand,application_id:'p4-anf-hco-review' as const,state:'QUEUED',created_at:'2026-12-07T00:00:00Z'};
const app={application_id:'p4-anf-hco-review',module_id:'P4',name:'活动复查',actions:['view','execute'],active:true,revision:1};
const task=():ReviewCollection=>({...row,state:'COMPLETED',employee_id:'fixture-owner',module_id:'P4',revision:1,review_outcome:'FAIL',shop_id:'ANF0S01',
  collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'},review_result:reviewResultFixture()});
const queued=():ReviewCollection=>({...task(),state:'QUEUED',start_status:'MANUAL',review_outcome:'UNKNOWN',review_result:{source_state:'NOT_CONNECTED',outcome:'UNKNOWN'}});
const props={row,apps:[app],brands:[]};
beforeEach(()=>{
  user.is_superadmin=false;
  vi.mocked(coreAll).mockReset().mockResolvedValue([app]);
  vi.mocked(browserRegistration).mockReset();
  vi.mocked(readReviewCollection).mockReset().mockResolvedValue(task());vi.mocked(openOperations).mockReset().mockResolvedValue([]);
  vi.mocked(getOperation).mockReset().mockResolvedValue({state:'COMMITTED',acknowledgement_state:'ACKNOWLEDGED',operation_type:'execution.display-name.update',result_ref:{id:row.execution_id}} as never);
  vi.mocked(findAnfSubmissionForTask).mockReset().mockReturnValue({phase:'COMPLETE',task_id:row.task_id,execution_id:row.execution_id,key:'original-key'} as never);
  vi.mocked(readAnfTaskMetadata).mockReset().mockReturnValue({name:{operationId:'original-name-operation'}} as never);
  vi.mocked(coreRequest).mockReset().mockResolvedValue({execution_id:row.execution_id,display_name:'原任务',revision:1});
  vi.mocked(readTaskNotification).mockReset().mockRejectedValue(new ApiError(404,'RESOURCE_NOT_FOUND'));
  vi.mocked(listOperations).mockReset().mockResolvedValue({items:[],next_cursor:null});
});
afterEach(cleanup);
const directory=[{brand_id:brand,name:'测试品牌',status:'ACTIVE',access_epoch:1,revision:1}];
const viewPermission={employee_id:'fixture-owner',brand_id:brand,authorization_revision:1,
  permissions:[{module_id:'P4',application_id:app.application_id,action:'view'}]};
it.each(['denied','unavailable','otherOwner','otherBrand','inactive','noView','adminWithoutMembership'])('全部品牌权限未核实不得读取或执行 %s',async reason=>{
  if(reason==='inactive')vi.mocked(coreAll).mockResolvedValue([{...app,active:false}]);
  user.is_superadmin=reason==='adminWithoutMembership';
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(reason==='denied'||reason==='unavailable')throw new ApiError(reason==='denied'?403:503,'UNAVAILABLE');
    if(path.includes('/brand-memberships?'))return {employee_id:user.employee_id,brand_id:brand,configured:false,
      active:null,brand_epoch:null,current_brand_access_epoch:1,effective:false,revision:null};
    if(reason==='otherOwner')return {...viewPermission,employee_id:'other'};
    if(reason==='otherBrand')return {...viewPermission,brand_id:'other'};
    if(reason==='noView')return {...viewPermission,permissions:[{...viewPermission.permissions[0],action:'execute'}]};
    return viewPermission;
  });
  render(<MemoryRouter><EmployeeReviewTask {...props} apps={[]} brands={directory}/></MemoryRouter>);
  expect((await screen.findByRole('alert')).textContent).toMatch(reason==='unavailable'?/暂时无法核对品牌权限/:/当前账号无权查看/);
  expect(readReviewCollection).not.toHaveBeenCalled();
  expect(browserRegistration).not.toHaveBeenCalled();
  expect(screen.queryByRole('link')).toBeNull();
});
it('全部品牌只获查看权限时不读取员工机授权，不可执行',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(viewPermission);
  vi.mocked(readReviewCollection).mockResolvedValue(queued());
  render(<MemoryRouter><EmployeeReviewTask {...props} apps={[]} brands={directory}/></MemoryRouter>);
  await screen.findByRole('region',{name:'复查采集详情'});
  expect(readAnfTaskMetadata).not.toHaveBeenCalled();
  expect(browserRegistration).not.toHaveBeenCalled();
  expect(screen.queryByRole('link')).toBeNull();
});
it('授权核实期间移除品牌时，旧请求不能恢复详情',async()=>{
  let resolve!:(value:typeof viewPermission)=>void;
  vi.mocked(coreRequest).mockReturnValueOnce(new Promise(done=>{resolve=done;}));
  const view=render(<MemoryRouter><EmployeeReviewTask {...props} apps={[]} brands={directory}/></MemoryRouter>);
  expect(screen.getByText(/正在核对任务所属品牌/)).toBeTruthy();
  const signal=vi.mocked(coreAll).mock.calls[0][1];
  view.rerender(<MemoryRouter><EmployeeReviewTask {...props} apps={[]} brands={[]}/></MemoryRouter>);
  expect(signal?.aborted).toBe(true);
  resolve(viewPermission);
  await screen.findByText(/当前账号无权查看/);
  expect(readReviewCollection).not.toHaveBeenCalled();
  expect(browserRegistration).not.toHaveBeenCalled();
});
it('原任务详情读取同一任务的Core结果，显示差异且完成任务不再次开放执行',async()=>{
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  expect(await screen.findByRole('region',{name:'工作表核对明细'})).toBeTruthy();
  expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
  expect(readReviewCollection).toHaveBeenCalledWith({actorId:'fixture-owner',brandId:brand,view:'employee'},row.task_id,expect.any(AbortSignal));
  expect(screen.getByText('商品清单 · 存在差异')).toBeTruthy();
});
it('精确原提交与设置回执均已确认，才为待执行任务开放客户端入口',async()=>{
  vi.mocked(readReviewCollection).mockResolvedValue(queued());
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  const launch=await screen.findByRole('link',{name:'打开员工机执行复查'});
  expect(launch.getAttribute('href')).toContain('task_id=fixture-task');expect(getOperation).toHaveBeenCalled();
});
it('排期未到点只读原计划，不提前签发或显示客户端执行入口',async()=>{
  vi.mocked(readReviewCollection).mockResolvedValue({...queued(),state:'SCHEDULED',start_status:undefined,schedule_id:'schedule-1',scheduled_for:'2035-01-02T02:00:00Z',schedule_status:'SCHEDULED'});
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  expect(await screen.findByText('已排期')).toBeTruthy();expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
  expect(findAnfSubmissionForTask).not.toHaveBeenCalled();expect(getOperation).not.toHaveBeenCalled();
});
it('插件派发记录与返回的员工机任务冲突时不唤起员工机或释放占用',async()=>{
  vi.mocked(readReviewCollection).mockResolvedValue(queued());
  render(<MemoryRouter><EmployeeReviewTask {...props} row={{...row,execution_device:'browser'}}/></MemoryRouter>);
  await screen.findByRole('alert');
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByText('核实店铺和电脑状态')).toBeNull();
  expect(findAnfSubmissionForTask).not.toHaveBeenCalled();
});
it('执行绑定不符的结果不渲染，也不开放客户端',async()=>{
  vi.mocked(readReviewCollection).mockResolvedValue({...task(),execution_id:'another-execution'});
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  expect(await screen.findByRole('alert')).toBeTruthy();expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
  expect(screen.queryByRole('table')).toBeNull();
});
it('只有查看权仍可看结果，不能唤起执行或触碰提交记录',async()=>{
  render(<MemoryRouter><EmployeeReviewTask {...props} apps={[{...app,actions:['view']}]}/></MemoryRouter>);
  await screen.findByRole('region',{name:'工作表核对明细'});expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
  expect(openOperations).not.toHaveBeenCalled();expect(findAnfSubmissionForTask).not.toHaveBeenCalled();
});
it('未确认回执保留结果可读，但阻断执行，不产生任何重新提交',async()=>{
  vi.mocked(openOperations).mockResolvedValue([{state:'UNKNOWN'}] as never);
  vi.mocked(readReviewCollection).mockResolvedValue(queued());
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  expect(await screen.findByRole('link',{name:'核对任务设置'})).toBeTruthy();
  expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
});
it('原任务设置缺失或仍待确认时，不能从执行记录绕过原提交门禁',async()=>{
  vi.mocked(readReviewCollection).mockResolvedValue(queued());
  vi.mocked(readAnfTaskMetadata).mockReturnValue(null);
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  await screen.findByRole('link',{name:'核对任务设置'});expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
  expect(getOperation).not.toHaveBeenCalled();
});
it('另一浏览器没有原提交证据时，即使没有待处理回执也不放行',async()=>{
  vi.mocked(readReviewCollection).mockResolvedValue(queued());vi.mocked(findAnfSubmissionForTask).mockReturnValue(null);
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  await screen.findByRole('link',{name:'核对任务设置'});expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
  expect(openOperations).not.toHaveBeenCalled();
});
const confirmedName=()=>({operation_id:'original-server-name',operation_type:'execution.display-name.update',state:'COMMITTED',acknowledgement_state:'ACKNOWLEDGED',
  result_ref:{type:'execution-display-name',id:row.execution_id,employee_id:'fixture-owner',brand_id:brand,module_id:'P4',application_id:app.application_id,revision:1}});
function anotherBrowser(){
  vi.mocked(readReviewCollection).mockResolvedValue({...queued(),file_archive:{inputs:{state:'VERIFIED',files:[{file_id:'original-file'}]}}});
  vi.mocked(findAnfSubmissionForTask).mockReturnValue(null);
  vi.mocked(listOperations).mockResolvedValue({items:[confirmedName()],next_cursor:null} as never);
}
it('跨浏览器凭Core原对象和同范围已确认回执接续原任务，全程只读',async()=>{
  anotherBrowser();
  vi.mocked(listOperations).mockResolvedValueOnce({items:[],next_cursor:'original-next'}).mockResolvedValueOnce({items:[confirmedName()],next_cursor:null} as never);
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  expect((await screen.findByRole('link',{name:'打开员工机执行复查'})).getAttribute('href')).toContain('task_id=fixture-task');
  expect(listOperations).toHaveBeenCalledWith('fixture-owner','recent','original-next',expect.any(AbortSignal));
  expect(coreRequest).toHaveBeenCalledWith('/me/executions/fixture-execution/display-name',{signal:expect.any(AbortSignal)});
  expect(readAnfTaskMetadata).not.toHaveBeenCalled();expect(getOperation).not.toHaveBeenCalled();
});
it.each(['UNKNOWN','PENDING','NOT_APPLIED'])('跨浏览器%s回执不能放行',async state=>{
  anotherBrowser();vi.mocked(listOperations).mockResolvedValue({items:[{...confirmedName(),state}],next_cursor:null} as never);
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  await screen.findByRole('link',{name:'核对任务设置'});expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
});
it.each([{employee_id:'another-owner'},{brand_id:'another-brand'},{application_id:'another-app'},{module_id:'P1'},{id:'another-execution'},{revision:2}])('跨浏览器拒绝不符的对象引用%j',async mismatch=>{
  anotherBrowser();const receipt=confirmedName();vi.mocked(listOperations).mockResolvedValue({items:[{...receipt,result_ref:{...receipt.result_ref,...mismatch}}],next_cursor:null} as never);
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  await screen.findByRole('link',{name:'核对任务设置'});expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
});
it('跨浏览器已确认名称仍不能绕过其他未核实操作',async()=>{
  anotherBrowser();vi.mocked(openOperations).mockResolvedValue([{state:'UNKNOWN'}] as never);
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  await screen.findByRole('link',{name:'核对任务设置'});expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
});
it('跨浏览器已提交但未确认的名称不能放行',async()=>{
  anotherBrowser();vi.mocked(listOperations).mockResolvedValue({items:[{...confirmedName(),acknowledgement_state:'UNACKNOWLEDGED'}],next_cursor:null} as never);
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  await screen.findByRole('link',{name:'核对任务设置'});expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
});
it('跨浏览器原件归档未确认不能放行',async()=>{
  anotherBrowser();vi.mocked(readReviewCollection).mockResolvedValue({...queued(),file_archive:{inputs:{state:'PENDING',files:[]}}});
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  await screen.findByRole('link',{name:'核对任务设置'});expect(coreRequest).not.toHaveBeenCalled();expect(listOperations).not.toHaveBeenCalled();
});
it('本地待核提交不能被服务器已保存的名称放行',async()=>{
  anotherBrowser();vi.mocked(findAnfSubmissionForTask).mockReturnValue({phase:'UPLOAD_PENDING'} as never);
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  await screen.findByRole('link',{name:'核对任务设置'});expect(listOperations).not.toHaveBeenCalled();
});
it('跨浏览器提醒投递后仍应匹配原创建回执',async()=>{
  anotherBrowser();vi.mocked(readTaskNotification).mockResolvedValue({notification_id:'original-reminder',execution_id:row.execution_id,revision:3,status:'ACCEPTED',enabled:true} as never);
  const reminder={...confirmedName(),acknowledgement_mode:'OBJECT_VERIFIED',operation_type:'task-notification.create',result_ref:{...confirmedName().result_ref,type:'task-notification',id:'original-reminder',execution_id:row.execution_id}};
  vi.mocked(listOperations).mockResolvedValue({items:[confirmedName(),reminder],next_cursor:null} as never);
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  await screen.findByRole('link',{name:'打开员工机执行复查'});
});
it('跨浏览器提醒存在却缺少回执不能放行',async()=>{
  anotherBrowser();vi.mocked(readTaskNotification).mockResolvedValue({notification_id:'original-reminder',execution_id:row.execution_id,revision:3,status:'ACCEPTED',enabled:true} as never);
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  await screen.findByRole('link',{name:'核对任务设置'});expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
});
it.each([new ApiError(403,'PERMISSION_DENIED'),new ApiError(503,'UNAVAILABLE')])('提醒读取失败不能误当未开启',async error=>{
  anotherBrowser();vi.mocked(readTaskNotification).mockRejectedValue(error);
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  await screen.findByRole('link',{name:'核对任务设置'});expect(listOperations).not.toHaveBeenCalled();
});
it('跨浏览器回执分页循环不能当完整核验',async()=>{
  anotherBrowser();vi.mocked(listOperations).mockResolvedValue({items:[confirmedName()],next_cursor:'same-cursor'} as never);
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  await screen.findByRole('link',{name:'核对任务设置'});expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
});
it('范围变化立刻清除旧数据并取消旧请求，迟到响应不能闪回',async()=>{
  let resolve!:(value:ReviewCollection)=>void;
  vi.mocked(readReviewCollection).mockReturnValueOnce(new Promise(done=>{resolve=done;}));
  const view=render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  await waitFor(()=>expect(readReviewCollection).toHaveBeenCalledTimes(1));const signal=vi.mocked(readReviewCollection).mock.calls[0][2];
  view.rerender(<MemoryRouter><EmployeeReviewTask {...props} apps={[]}/></MemoryRouter>);
  expect(signal?.aborted).toBe(true);resolve(task());
  expect(screen.getByRole('alert')).toHaveProperty('textContent','当前账号无权查看此品牌的复查任务。');
  expect(screen.queryByRole('table')).toBeNull();
});
it('HCO 原单提醒从创建到接收可核对，取消未确认不能用原创建回执接续',async()=>{
  const brand_id='ac21743329a6a4f80f7be4438c19c5ef';
  anotherBrowser();
  vi.mocked(readReviewCollection).mockResolvedValue({...queued(),brand_id,file_archive:{inputs:{state:'VERIFIED',files:[{file_id:'original-file'}]}}});
  const acknowledgement_mode='OBJECT_VERIFIED';
  const name={...confirmedName(),result_ref:{...confirmedName().result_ref,brand_id}};
  const reminder={...name,operation_type:'task-notification.create',acknowledgement_mode,
    result_ref:{...name.result_ref,type:'task-notification',id:'original-reminder',execution_id:row.execution_id}};
  vi.mocked(listOperations).mockResolvedValue({items:[name,reminder],next_cursor:null} as never);
  const notice={notification_id:'original-reminder',execution_id:row.execution_id,revision:3,status:'ACCEPTED',enabled:true};
  vi.mocked(readTaskNotification).mockResolvedValue(notice as never);
  const view=<MemoryRouter><EmployeeReviewTask {...props} row={{...row,brand_id}}/></MemoryRouter>;
  const first=render(view);await screen.findByRole('link',{name:'打开员工机执行复查'});first.unmount();
  vi.mocked(readTaskNotification).mockResolvedValue({...notice,enabled:false,revision:4} as never);
  render(view);await screen.findByRole('link',{name:'核对任务设置'});
  expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
});

it.each(['AUTO','AUTHORIZED','STORE_BUSY','EXPIRED','UNAVAILABLE',undefined] as const)('非手动授权 %s 即使已核对设置也不开放员工机入口',async start_status=>{
  vi.mocked(readReviewCollection).mockResolvedValue({...queued(),start_status});
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  await screen.findByRole('region',{name:'复查采集详情'});
  expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
  expect(screen.queryByRole('link',{name:'核对任务设置'})).toBeNull();
  expect(findAnfSubmissionForTask).not.toHaveBeenCalled();
  expect(getOperation).not.toHaveBeenCalled();
});
it('已登记的插件任务等待接单，不检查员工机授权，不打开员工机，不暴露核对设置入口',async()=>{
  vi.mocked(readReviewCollection).mockResolvedValue({...queued(),execution_device:'browser',start_status:undefined});
  vi.mocked(browserRegistration).mockResolvedValueOnce('registered');
  render(<MemoryRouter><EmployeeReviewTask {...props}/></MemoryRouter>);
  expect(await screen.findByText(/等待浏览器插件接单/)).toBeTruthy();
  expect(browserRegistration).toHaveBeenCalledWith({brand_id:brand,task_id:row.task_id,execution_id:row.execution_id},expect.any(AbortSignal));
  expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
  expect(screen.queryByRole('link',{name:'核对任务设置'})).toBeNull();
  expect(readAnfTaskMetadata).not.toHaveBeenCalled();
});

import {verifyActivity} from '../api/anfPreflight';
vi.mock('../api/anfPreflight',()=>({verifyActivity:vi.fn(async()=>{})}));
import React from 'react';
import {webcrypto} from 'node:crypto';
import {afterEach,beforeEach,expect,it,onTestFinished,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {ApiError,coreRequest} from '../api/core';
import {openOperations,type OperationReceipt} from '../api/operations';
import {TaskStepNotApplied} from '../api/taskStepFailure';
import * as api from '../api/anfReview';
import * as submissions from '../api/anfReviewSubmission';
import * as metadata from '../api/anfReviewMetadata';
import {readReviewCollection} from '../api/reviewCollections';
import {registerBrowserStart} from '../api/anfBrowserJobs';
import {checkBrowserPlugin} from './AnfBrowserComparison';
import AnfReviewPreparation from './AnfReviewPreparation';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
vi.mock('../api/operations',async original=>({...await original<typeof import('../api/operations')>(),openOperations:vi.fn()}));
vi.mock('../api/anfReview',async original=>({...await original<typeof import('../api/anfReview')>(),prepareAnfWorkbook:vi.fn(),inspectAnfWorkbook:vi.fn(),filterAnfWorkbook:vi.fn(),previewAnfWorkbook:vi.fn(),readAnfTask:vi.fn()}));
vi.mock('./AnfBrowserComparison',()=>({checkBrowserPlugin:vi.fn()}));
vi.mock('../api/anfBrowserJobs',()=>({registerBrowserStart:vi.fn(),browserRegistration:vi.fn(async()=>'missing')}));
vi.mock('../api/anfReviewSubmission',()=>({startAnfSubmission:vi.fn(),getPendingAnfSubmission:vi.fn(),reconcileAnfSubmission:vi.fn(),resumeAnfSubmission:vi.fn(),archiveCompletedAnfSubmission:vi.fn(),correctRejectedAnfSchedule:vi.fn()}));
vi.mock('../api/anfReviewMetadata',()=>({readAnfTaskMetadata:vi.fn(),prepareAnfTaskMetadata:vi.fn(),confirmAnfTaskMetadata:vi.fn(),renewUnappliedAnfMetadata:vi.fn()}));
vi.mock('../api/reviewCollections',async original=>({...await original<typeof import('../api/reviewCollections')>(),readReviewCollection:vi.fn()}));
const scope:api.AnfScope={employee_id:'fixture-owner',brand_id:'e4df136a99874a164cf5910e8f8921c9',application_id:'p4-anf-hco-review',shop_id:'ANF0S01'};
const workbook={scope:{...scope,brand:'ANF' as const},standard_sha256:'b'.repeat(64),file_name:'source.xlsx',file_size:5};
const props={scope,taskName:'AF 商品与标签复查',plannedTime:null,onBack:vi.fn(),onDenied:vi.fn()};
const meta={version:1 as const,scope,submissionKey:'key',name:{display_name:props.taskName,operationId:'op',idempotencyKey:'idem'}};
const headers=[{index:0,label:'Brand',letter:'A'},{index:1,label:'Price Flag',letter:'B'},{index:2,label:'商品编号',letter:'C'},{index:3,label:'分组',letter:'D'}];
const sheet=(name:string)=>({name,valid:true,fields:{brand:0,flag:1,code:2},headers,estimated_rows:2,error:null,price_flag_options:[{value:'RL',count:1},{value:'OTHER',count:1}]});
let pending:submissions.AnfSubmission|null;
const journal=()=>({version:1,scope,file:{name:'source.xlsx',size:5,sha256:workbook.standard_sha256},key:'key',phase:'CREATE_PENDING',attempted:{create:false,upload:false,dispatch:false}} as submissions.AnfSubmission);
const task=()=>({...scope,task_id:'fixture-task',execution_id:'fixture-execution',state:'QUEUED'} as api.AnfTask);
beforeEach(()=>{
  vi.clearAllMocks();pending=null;
  vi.mocked(openOperations).mockReset().mockResolvedValue([]);
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path==='/me')return {employee_id:scope.employee_id,status:'ACTIVE'};
    if(path==='/me/platform-tasks/fixture-execution')return {...task(),module_id:'P4'};
    throw new Error('unexpected request');
  });
  vi.mocked(checkBrowserPlugin).mockResolvedValue(true);
  vi.mocked(submissions.getPendingAnfSubmission).mockImplementation(()=>pending);
  vi.mocked(submissions.reconcileAnfSubmission).mockResolvedValue('unknown');
  vi.mocked(submissions.startAnfSubmission).mockImplementation(async()=>{pending=journal();return pending;});
  vi.mocked(submissions.resumeAnfSubmission).mockImplementation(async()=>{pending={...pending!,phase:'COMPLETE',task_id:'fixture-task',execution_id:'fixture-execution'};return task();});
  vi.mocked(metadata.readAnfTaskMetadata).mockReturnValue(null);
  vi.mocked(metadata.prepareAnfTaskMetadata).mockResolvedValue(meta);
  vi.mocked(metadata.confirmAnfTaskMetadata).mockResolvedValue(meta);
  vi.mocked(metadata.renewUnappliedAnfMetadata).mockResolvedValue(meta);
  vi.mocked(api.prepareAnfWorkbook).mockResolvedValue({sheets:[sheet('current'),sheet('baseline')]} as api.AnfInspection);
  vi.mocked(api.previewAnfWorkbook).mockResolvedValue({additive_checked:false,sheets:[{sheet_name:'current',data_rows:2,matched_rows:1,unique_count:1,is_baseline:false}]} as api.AnfPreview);
  vi.mocked(readReviewCollection).mockResolvedValue({...task(),start_status:'MANUAL',module_id:'P4',revision:3,review_outcome:'UNKNOWN',collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'}} as never);
});
afterEach(cleanup);
it.each(['clear','active','queued'] as const)('新建时先自动查回旧提交，不补发原任务 %s',async state=>{
  pending=journal();
  vi.mocked(submissions.reconcileAnfSubmission).mockImplementationOnce(async()=>{
    if(state==='clear') pending=null;
    return state;
  });
  render(<AnfReviewPreparation {...props} device="browser"/>);
  if(state==='clear'){
    await screen.findByLabelText('表头行');
    expect(screen.queryByText(/核对并继续原任务/)).toBeNull();
  }else if(state==='active'){
    await screen.findByText(/原任务已提交/);
    expect(screen.queryByLabelText('Excel 原表')).toBeNull();
  }else{
    await screen.findByText(/中台已有原任务，执行登记待核实/);
    expect(screen.getByRole('button',{name:'核对并继续原任务'})).toBeTruthy();
  }
  expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
  expect(submissions.resumeAnfSubmission).not.toHaveBeenCalled();
  expect(registerBrowserStart).not.toHaveBeenCalled();
});
it.each([true,false])('无效表折叠显示，只有没有可用表时才提示更正表头 %s',async usable=>{
  const bad = {...sheet('价格汇总'),valid:false,headers:[],price_flag_options:[],error:'缺少商品编号'};
  vi.mocked(api.prepareAnfWorkbook).mockResolvedValueOnce({sheets:usable ? [bad,sheet('资料表')] : [bad]} as api.AnfInspection);
  render(<AnfReviewPreparation {...props}/>);
  fireEvent.change(screen.getByLabelText('Excel 原表'),{target:{files:[new File(['synthetic'],'source.xlsx')]}});
  fireEvent.click(screen.getByRole('button',{name:'读取原表'}));
  expect((await screen.findByText('已跳过 1 张工作表')).closest('details')?.open).toBe(false);
  expect(Boolean(screen.queryByText(/未找到可复查的工作表/))).toBe(!usable);
  expect(Boolean(screen.queryByLabelText('资料表'))).toBe(usable);
});
it('等待33秒显示实际阶段和处理办法，超时保留原文件且不自动重传',async()=>{
  vi.useFakeTimers({toFake:['setInterval','clearInterval','performance']});
  try{
    let fail!:()=>void;
    vi.mocked(api.prepareAnfWorkbook).mockImplementationOnce((_scope,_file,_signal,_draft,stage)=>{
      stage!('send');
      return new Promise((_,reject)=>{fail=()=>reject(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'));});
    });
    render(<AnfReviewPreparation {...props}/>);
    fireEvent.change(screen.getByLabelText('Excel 原表'),{target:{files:[new File(['sheet'],'source.xlsx')]}});
    const button=screen.getByRole('button',{name:'读取原表'});
    fireEvent.click(button);
    expect(screen.getByText(/等待中台返回原表/)).toBeTruthy();
    expect(screen.queryByText(/等待时间较长/)).toBeNull();
    act(()=>{vi.advanceTimersByTime(33000);});
    expect(screen.getByText('已等待 33 秒')).toBeTruthy();
    expect(screen.getByText(/单次上传请求最多等待 3 分钟/)).toBeTruthy();
    expect(screen.getByText(/无需刷新或重复上传/)).toBeTruthy();
    fireEvent.click(button);
    await act(async()=>fail());
    expect(screen.getByRole('alert').textContent).toContain('先查回原记录');
    expect(button.matches(':disabled')).toBe(false);
    expect(api.prepareAnfWorkbook).toHaveBeenCalledTimes(1);
  }finally{vi.useRealTimers();}
});
it('临时重新核权不取消已发出的只读原表检查，恢复后可继续，不创建任务',async()=>{
  let requestSignal:AbortSignal|undefined, finish!:(result:api.AnfInspection)=>void;
  vi.mocked(api.prepareAnfWorkbook).mockImplementation((_scope,_file,signal)=>{
    requestSignal=signal;return new Promise(resolve=>{finish=resolve;});
  });
  const view=render(<AnfReviewPreparation {...props}/>);
  fireEvent.change(screen.getByLabelText('Excel 原表'),{target:{files:[new File(['synthetic'],'source.xlsx')]}});
  fireEvent.click(screen.getByRole('button',{name:'读取原表'}));
  expect(screen.getByRole('progressbar',{name:'原表读取进度'}).hasAttribute('value')).toBe(false);
  expect(screen.getByText('已等待 0 秒')).toBeTruthy();
  expect(screen.getByText(/正在核对本机文件，尚未上传/)).toBeTruthy();
  const progress = vi.mocked(api.prepareAnfWorkbook).mock.calls.at(-1)![4]!;
  act(()=>progress('lookup'));
  expect(screen.getByText(/正在查回这份原表的准备记录/)).toBeTruthy();
  act(()=>progress('send'));
  expect(screen.getByText(/无需重复上传/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'读取原表'}));
  expect(api.prepareAnfWorkbook).toHaveBeenCalledTimes(1);
  view.rerender(<AnfReviewPreparation {...props} suspended/>);
  expect(requestSignal?.aborted).toBe(false);
  expect((screen.getByRole('button',{name:'确认原表并创建任务'}) as HTMLButtonElement).disabled).toBe(true);
  view.rerender(<AnfReviewPreparation {...props}/>);
  await act(async()=>finish({sheets:[sheet('current')]} as api.AnfInspection));
  expect(await screen.findByRole('checkbox',{name:'current'})).toBeTruthy();
  expect(api.prepareAnfWorkbook).toHaveBeenCalledTimes(1);
  expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
});
it('真正离开已授权范围时仍取消未完成原表读取',()=>{
  let requestSignal:AbortSignal|undefined;
  vi.mocked(api.prepareAnfWorkbook).mockImplementation((_scope,_file,signal)=>{
    requestSignal=signal;return new Promise(()=>{});
  });
  const view=render(<AnfReviewPreparation {...props}/>);
  fireEvent.change(screen.getByLabelText('Excel 原表'),{target:{files:[new File(['synthetic'],'source.xlsx')]}});
  fireEvent.click(screen.getByRole('button',{name:'读取原表'}));
  view.unmount();
  expect(requestSignal?.aborted).toBe(true);
  expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
});
it('受保护任务提交遇到重新核权仍立即取消，不能按只读请求继续',async()=>{
  const view=render(<AnfReviewPreparation {...props}/>);
  await prepare();
  let requestSignal:AbortSignal|undefined;
  vi.mocked(submissions.resumeAnfSubmission).mockImplementation((_scope,_file,signal)=>{
    requestSignal=signal;return new Promise(()=>{});
  });
  fireEvent.click(screen.getByRole('button',{name:'确认原表并创建任务'}));
  await waitFor(()=>expect(requestSignal).toBeInstanceOf(AbortSignal));
  view.rerender(<AnfReviewPreparation {...props} suspended/>);
  expect(requestSignal?.aborted).toBe(true);
  expect(submissions.resumeAnfSubmission).toHaveBeenCalledTimes(1);
  expect(metadata.confirmAnfTaskMetadata).not.toHaveBeenCalled();
});
it('只有权威确认未生效时才在原准备页面修正时间，同任务继续设置',async()=>{
  pending={...journal(),phase:'SCHEDULE_PENDING',task_id:'fixture-task',scheduled_for:'2035-01-02T02:00:00.000Z',attempted:{create:true,upload:true,dispatch:false,schedule:true}};
  vi.mocked(metadata.readAnfTaskMetadata).mockReturnValue(meta);
  const rejected={...task(),execution_id:undefined,state:'PREPARED',scheduled_for:'2035-01-02T02:00:00Z',schedule_rejection:{outcome:'NOT_APPLIED' as const,due_at:'2035-01-02T02:00:00Z',code:'REVIEW_SCHEDULE_OUTSIDE_BINDING'}};
  vi.mocked(submissions.resumeAnfSubmission).mockResolvedValueOnce(rejected).mockResolvedValue(task());
  vi.mocked(submissions.correctRejectedAnfSchedule).mockResolvedValue({...task(),state:'SCHEDULED',schedule_id:'schedule-1',scheduled_for:'2035-01-03T02:00:00Z'});
  render(<AnfReviewPreparation {...props}/>);
  vi.spyOn(api,'describeAnfFile').mockResolvedValueOnce(pending.file);
  fireEvent.change(await screen.findByLabelText('Excel 原表'),{target:{files:[new File(['same'],'source.xlsx')]}});
  await waitFor(()=>expect((screen.getByRole('button',{name:'核对并继续原任务'}) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button',{name:'核对并继续原任务'}));
  const input=await screen.findByLabelText('新的计划时间');
  fireEvent.change(input,{target:{value:'2035-01-03T10:00'}});
  expect(openOperations).not.toHaveBeenCalled();
  vi.mocked(openOperations).mockResolvedValueOnce([{state:'COMMITTED',acknowledgement_state:'UNACKNOWLEDGED'} as OperationReceipt]);
  fireEvent.click(screen.getByRole('button',{name:'确认修正原任务时间'}));
  await screen.findByRole('link',{name:'我的操作'});
  expect(submissions.correctRejectedAnfSchedule).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'确认修正原任务时间'}));
  await waitFor(()=>expect(submissions.correctRejectedAnfSchedule).toHaveBeenCalledWith(scope,'key',new Date('2035-01-03T10:00').toISOString(),expect.any(AbortSignal)));
  await waitFor(()=>expect(metadata.confirmAnfTaskMetadata).toHaveBeenCalled());
  expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
  expect(openOperations).toHaveBeenCalledTimes(2);
});
it('排期提前保留原接收对象，必须明确选新提醒时间才能提交',async()=>{
  pending={...journal(),phase:'SCHEDULE_PENDING',task_id:'fixture-task',scheduled_for:'2035-01-10T02:00:00.000Z',attempted:{create:true,upload:true,dispatch:false,schedule:true}};
  vi.mocked(metadata.readAnfTaskMetadata).mockReturnValue({...meta,notification:{operationId:'notify-op',idempotencyKey:'notify-idem',preference:{enabled:true,kind:'person',recipient_id:'cd2a1cb3-aa2d-4a52-87b2-145729f13ef9',remind_at:'2035-01-09T02:00:00Z'}}});
  vi.mocked(submissions.resumeAnfSubmission).mockResolvedValueOnce({...task(),execution_id:undefined,state:'PREPARED',scheduled_for:'2035-01-10T02:00:00Z',schedule_rejection:{outcome:'NOT_APPLIED',due_at:'2035-01-10T02:00:00Z',code:'REVIEW_SCHEDULE_OUTSIDE_BINDING'}}).mockResolvedValue(task());
  vi.mocked(submissions.correctRejectedAnfSchedule).mockResolvedValue(task());
  render(<AnfReviewPreparation {...props}/>);
  vi.spyOn(api,'describeAnfFile').mockResolvedValueOnce(pending.file);
  fireEvent.change(await screen.findByLabelText('Excel 原表'),{target:{files:[new File(['same'],'source.xlsx')]}});
  await waitFor(()=>expect((screen.getByRole('button',{name:'核对并继续原任务'}) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button',{name:'核对并继续原任务'}));
  fireEvent.change(await screen.findByLabelText('新的计划时间'),{target:{value:'2035-01-03T10:00'}});
  expect((screen.getByRole('button',{name:'确认修正原任务时间'}) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('新的提醒时间'),{target:{value:'2035-01-03T09:00'}});
  fireEvent.click(screen.getByRole('button',{name:'确认修正原任务时间'}));
  await waitFor(()=>expect(submissions.correctRejectedAnfSchedule).toHaveBeenCalledWith(scope,'key',new Date('2035-01-03T10:00').toISOString(),expect.any(AbortSignal),new Date('2035-01-03T09:00').toISOString()));
});
async function inspect(source=new File(['synthetic fixture'],'source.xlsx')) {
  fireEvent.change(screen.getByLabelText('Excel 原表'),{target:{files:[source]}});
  fireEvent.click(screen.getByRole('button',{name:'读取原表'}));
  await screen.findByRole('checkbox',{name:'current'});
  return source;
}
async function prepare(selectFlag=true) {
  const source=await inspect();
  fireEvent.click(screen.getByRole('checkbox',{name:'current'}));
  if (selectFlag) fireEvent.click(screen.getByLabelText('RL（1）'));
  fireEvent.change(screen.getByLabelText('活动编号'),{target:{value:'P123'}});
  fireEvent.click(screen.getByRole('button',{name:'核对原表范围'}));
  await screen.findByRole('region',{name:'原表范围预览'});
  return source;
}
it('真实来源候选、原表范围及已有任务入口沿用创建框架，不因准备而派发',async ()=>{
  render(<AnfReviewPreparation {...props}/>);const source=await prepare();
  const summary = screen.getByRole('region',{name:'原表范围预览'});
  expect(summary.textContent).toContain('本次范围去重后 1 款商品');
  expect(summary.textContent).toContain('全表 2 行 · 本次范围 1 行');
  expect(api.prepareAnfWorkbook).toHaveBeenCalledWith(scope,source,expect.any(AbortSignal),expect.any(Function),expect.any(Function),expect.any(Function));
  expect(screen.getByRole('checkbox',{name:'OTHER（1）'})).toBeTruthy();
  expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'确认原表并创建任务'}));
  const launch=await screen.findByRole('link',{name:'打开员工机执行复查'});
  expect(launch.getAttribute('href')).toContain('ops-p4-review://start?');
  expect(submissions.startAnfSubmission).toHaveBeenCalledWith(scope,source,expect.objectContaining({activity_id:'P123',sheets:['current']}),undefined,expect.objectContaining({additive_checked:false}),undefined,expect.any(AbortSignal));
  expect(metadata.confirmAnfTaskMetadata).toHaveBeenCalledWith(scope,'key','fixture-execution',expect.any(AbortSignal));
  expect(screen.getByText('此任务尚未接入采集进度，数量与完整性未知。')).toBeTruthy();
  expect(screen.queryByText('复查通过')).toBeNull();
});
it('原表、筛选或活动变化后原预览失效，不能沿用旧确认',async ()=>{
  render(<AnfReviewPreparation {...props}/>);await prepare();
  fireEvent.click(screen.getByRole('checkbox',{name:'OTHER（1）'}));
  expect(screen.queryByRole('region',{name:'原表范围预览'})).toBeNull();
  expect(screen.getByRole('button',{name:'确认原表并创建任务'}).hasAttribute('disabled')).toBe(true);
});
it('改表头立即清空旧范围，保留原件和活动，Price Flag 可选，RP/RL 列筛选始终使用新行号',async()=>{
  const preparation={task_id:'stored',key:'key',employee_id:scope.employee_id,original_state:'VERIFIED' as const};
  const current={...sheet('current'),headers:[...headers.slice(0,3),{index:3,label:'RP/RL',letter:'D'}]};
  vi.mocked(api.prepareAnfWorkbook).mockResolvedValueOnce({sheets:[current],preparation} as api.AnfInspection);
  vi.mocked(api.inspectAnfWorkbook).mockResolvedValueOnce({sheets:[{...current,header_row:5}],preparation,header_row:5} as api.AnfInspection)
    .mockResolvedValueOnce({sheets:[current],preparation} as api.AnfInspection);
  vi.mocked(api.filterAnfWorkbook).mockResolvedValueOnce({values:[{key:'s:RP',label:'RP',count:1}]} as api.AnfFilterValues);
  render(<AnfReviewPreparation {...props}/>);
  const source=await prepare();
  const row=screen.getByLabelText('表头行');
  fireEvent.change(row,{target:{value:'5'}});
  expect(screen.queryByRole('region',{name:'原表范围预览'})).toBeNull();
  expect(screen.queryByRole('checkbox',{name:'current'})).toBeNull();
  expect(screen.getByRole('button',{name:'确认原表并创建任务'}).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'读取原表'}));
  const currentBox=await screen.findByRole('checkbox',{name:'current'});
  expect(api.inspectAnfWorkbook).toHaveBeenCalledWith(scope,source,expect.any(AbortSignal),preparation,5);
  expect((currentBox as HTMLInputElement).checked).toBe(false);
  expect((screen.getByLabelText('活动编号') as HTMLInputElement).value).toBe('P123');
  fireEvent.click(currentBox);
  expect(screen.getByText('current · Price Flag（可多选，留空不限）')).toBeTruthy();
  fireEvent.click(screen.getByText('添加列筛选'));
  fireEvent.change(screen.getByLabelText('工作表'),{target:{value:'current'}});
  const column=screen.getByLabelText('筛选列');
  expect(within(column).queryByRole('option',{name:/Price Flag/})).toBeNull();
  expect(within(column).getByRole('option',{name:'D · RP/RL'})).toBeTruthy();
  fireEvent.change(column,{target:{value:'3'}});
  fireEvent.click(screen.getByRole('button',{name:'读取可选值'}));
  await screen.findByRole('option',{name:'RP（1）'});
  expect(api.filterAnfWorkbook).toHaveBeenCalledWith(scope,source,expect.objectContaining({column_index:3,price_flags:[]}),
    expect.any(AbortSignal),preparation,5);
  fireEvent.click(screen.getByRole('button',{name:'核对原表范围'}));
  await screen.findByRole('region',{name:'原表范围预览'});
  expect(api.previewAnfWorkbook).toHaveBeenLastCalledWith(scope,source,expect.any(Object),expect.any(AbortSignal),preparation,5);
  fireEvent.change(row,{target:{value:''}});
  expect(screen.queryByRole('region',{name:'原表范围预览'})).toBeNull();
  expect(screen.queryByLabelText('原表筛选值')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'读取原表'}));
  await screen.findByRole('checkbox',{name:'current'});
  expect(api.inspectAnfWorkbook).toHaveBeenLastCalledWith(scope,source,expect.any(AbortSignal),preparation,undefined);
  expect(api.prepareAnfWorkbook).toHaveBeenCalledTimes(1);
  expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
});

it('插件选表前可填行号，错误行号不上传，修改后只读取指定行，单表自动预览不多加一步',async()=>{
  const preparation={task_id:'stored',key:'key',employee_id:scope.employee_id,original_state:'VERIFIED' as const};
  const only={...sheet('chosen'),header_row:2,price_flag_options:[{value:'RL',count:1}]};
  vi.mocked(api.prepareAnfWorkbook).mockResolvedValueOnce({sheets:[sheet('old')],preparation} as api.AnfInspection);
  vi.mocked(api.inspectAnfWorkbook).mockResolvedValueOnce({sheets:[only],preparation,header_row:2} as api.AnfInspection);
  vi.mocked(api.previewAnfWorkbook).mockResolvedValueOnce({header_row:2,preparation,preview_sha256:'a'.repeat(64),
    additive_checked:false,sheets:[]} as unknown as api.AnfPreview);
  render(<AnfReviewPreparation {...props} device="browser"/>);
  const row=screen.getByLabelText('表头行');
  for (const value of ['0','-1','1.5','1e2','1048577','abc']) {
    fireEvent.change(row,{target:{value}});
    expect(screen.getByRole('alert').textContent).toContain('1 到 1048576');
  }
  expect(api.prepareAnfWorkbook).not.toHaveBeenCalled();
  fireEvent.change(row,{target:{value:'2'}});
  const source=new File(['synthetic'],'original.xlsx');
  fireEvent.change(screen.getByLabelText('Excel 原表'),{target:{files:[source]}});
  expect(await screen.findByText(/已选 chosen/)).toBeTruthy();
  expect(api.inspectAnfWorkbook).toHaveBeenCalledWith(scope,source,expect.any(AbortSignal),preparation,2);
  expect(api.previewAnfWorkbook).toHaveBeenCalledWith(scope,source,expect.objectContaining({sheets:['chosen']}),
    expect.any(AbortSignal),preparation,2);
  expect(api.prepareAnfWorkbook).toHaveBeenCalledTimes(1);
  expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
});
it.each(['商品编号','商品编码','KIC'])('Brand 加 %s 两列可直接预览，保存模板时明确不限 Price Flag',async code=>{
  const current={...sheet('current'),has_price_flag:false,fields:{brand:0,code:1},price_flag_options:[],
    headers:[headers[0],{index:1,label:code,letter:'B'}]};
  vi.mocked(api.prepareAnfWorkbook).mockResolvedValueOnce({...workbook,sheets:[current]});
  const save=vi.fn();
  render(<AnfReviewPreparation {...props} onSaveTemplate={save}/>);
  const source=await prepare(false);
  expect(screen.queryByRole('group',{name:/Price Flag/})).toBeNull();
  expect(screen.getByRole('alert').textContent).toContain('请在执行设备选择浏览器插件');
  const selection={sheets:['current'],filters:[{sheet_name:'current',price_flags:[],columns:[]}]};
  expect(api.previewAnfWorkbook).toHaveBeenCalledWith(scope,source,expect.objectContaining(selection),expect.any(AbortSignal),undefined,undefined);
  fireEvent.click(screen.getByRole('button',{name:'保存为模板'}));
  expect(save).toHaveBeenCalledWith(expect.objectContaining({parameters:expect.objectContaining(selection)}));
});

it.each(['生效时间','促销生效时间'])('按 AK 的%s筛选无需价格标记，分清全表、本品牌、筛选和跨时段去重',async label=>{
  const current={...sheet('current'),has_price_flag:true,headers:[...headers,{index:36,label,letter:'AK'}]};
  const times=['12/01–12/07','12/06–12/12'];
  const keys=times.map(t=>'s:'+t);
  vi.mocked(api.prepareAnfWorkbook).mockResolvedValueOnce({...workbook,sheets:[current]});
  vi.mocked(api.filterAnfWorkbook).mockResolvedValueOnce({...workbook,sheet_name:'current',column_index:36,
    header:label,values:times.map((t,i)=>({key:keys[i],label:t,count:2}))});
  vi.mocked(api.previewAnfWorkbook).mockResolvedValueOnce({...workbook,additive_checked:false,sheets:[{
    sheet_name:'current',data_rows:10,brand_rows:6,matched_rows:4,unique_count:3,is_baseline:false,
    periods:times.map(value=>({value,count:2})),price_flags:[],applied_filters:[{column_index:36,header:label,values:times.map((t,i)=>({key:keys[i],label:t}))}]
  }]});
  render(<AnfReviewPreparation {...props}/>);
  const source=await inspect();
  fireEvent.click(screen.getByRole('checkbox',{name:'current'}));
  const rl=screen.getByLabelText('RL（1）') as HTMLInputElement;
  expect(rl.checked).toBe(false);
  fireEvent.click(screen.getByText('添加列筛选'));
  fireEvent.change(screen.getByLabelText('工作表'),{target:{value:'current'}});
  const column=screen.getByLabelText('筛选列');
  expect(within(column).getByRole('option',{name:'AK · '+label})).toBeTruthy();
  fireEvent.change(column,{target:{value:'36'}});
  fireEvent.click(screen.getByRole('button',{name:'读取可选值'}));
  const options=await screen.findByLabelText('原表筛选值') as HTMLSelectElement;
  expect(api.filterAnfWorkbook).toHaveBeenCalledWith(scope,source,expect.objectContaining({price_flags:[],column_index:36}),expect.any(AbortSignal),undefined,undefined);
  for (const option of options.options) option.selected=true;
  fireEvent.change(options);
  fireEvent.click(screen.getByRole('button',{name:'应用筛选'}));
  expect(screen.getByText(/AK · .*生效时间 · 2 个筛选值/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'核对原表范围'}));
  const summary=await screen.findByRole('region',{name:'原表范围预览'});
  expect(summary.textContent).toContain('全表 10 行 · 本品牌 6 行 · 本次范围 4 行');
  expect(summary.textContent).toContain('本次范围去重后 3 款商品');
  expect(summary.textContent).toContain('同款跨时段分别计数');
  for (const time of times) expect(within(summary).getByText(time+' · 2 款')).toBeTruthy();
  const columns=[{column_index:36,values:keys}];
  expect(api.previewAnfWorkbook).toHaveBeenLastCalledWith(scope,source,expect.objectContaining({
    filters:[{sheet_name:'current',price_flags:[],columns}]}),expect.any(AbortSignal),undefined,undefined);
  fireEvent.click(rl);
  expect(screen.queryByRole('region',{name:'原表范围预览'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'核对原表范围'}));
  await screen.findByRole('region',{name:'原表范围预览'});
  expect(api.previewAnfWorkbook).toHaveBeenLastCalledWith(scope,source,expect.objectContaining({
    filters:[{sheet_name:'current',price_flags:['RL'],columns}]}),expect.any(AbortSignal),undefined,undefined);
  fireEvent.click(rl);
  expect(rl.checked).toBe(false);
  expect(screen.getByRole('button',{name:'核对原表范围'}).hasAttribute('disabled')).toBe(false);
});
it.each([true,false])('旧模板未配置筛选保留 RL，新模板明确不限时不代选（历史模板 %s）',async legacy=>{
  const filters=legacy?[]:[{sheet_name:'current',price_flags:[],columns:[]}];
  const preset={kind:'af-hco-review' as const,schema_version:1 as const,parameters:{activity_id:'P456',sheets:['current'],filters,product_source:'DATA_QUERY' as const},column_headers:[]};
  vi.mocked(api.previewAnfWorkbook).mockResolvedValueOnce({...workbook,additive_checked:false,sheets:[{
    sheet_name:'current',data_rows:4,brand_rows:2,matched_rows:1,unique_count:1,is_baseline:false,
    periods:[{value:'',count:1}],price_flags:legacy?['RL']:[],applied_filters:[]
  }]});
  render(<AnfReviewPreparation {...props} preset={preset}/>);
  await inspect();
  expect((screen.getByLabelText('RL（1）') as HTMLInputElement).checked).toBe(legacy);
  fireEvent.click(screen.getByRole('button',{name:'核对原表范围'}));
  expect(await screen.findByText('未填写 · 1 款')).toBeTruthy();
  expect(screen.queryByText(/同款跨时段/)).toBeNull();
});
it.each([false,true])('两列原表可沿用无筛选的旧模板，已明确选择的标记不得静默移除（已选 %s）',async selected=>{
  const current={...sheet('current'),has_price_flag:false,fields:{brand:0,code:1},price_flag_options:[],
    headers:[headers[0],{index:1,label:'商品编码',letter:'B'}]};
  vi.mocked(api.prepareAnfWorkbook).mockResolvedValueOnce({...workbook,sheets:[current]});
  const filters=selected?[{sheet_name:'current',price_flags:['RL'],columns:[]}]:[];
  const preset={kind:'af-hco-review' as const,schema_version:1 as const,parameters:{activity_id:'P789',sheets:['current'],filters,product_source:'DATA_QUERY' as const},column_headers:[]};
  render(<AnfReviewPreparation {...props} preset={preset}/>);
  const source=await inspect();
  if (selected) {
    expect(await screen.findByRole('alert')).toHaveProperty('textContent','模板的工作表、标记或筛选列与本次原表不一致，请重新核对配置。');
    expect(api.previewAnfWorkbook).not.toHaveBeenCalled();
  } else {
    fireEvent.click(screen.getByRole('button',{name:'核对原表范围'}));
    await screen.findByRole('region',{name:'原表范围预览'});
    expect(api.previewAnfWorkbook).toHaveBeenCalledWith(scope,source,expect.objectContaining({
      filters:[{sheet_name:'current',price_flags:[],columns:[]}]}),expect.any(AbortSignal),undefined,undefined);
  }
});
it('累计基准只能选独立工作表，基准和列筛选保留表名内连续空格',async ()=>{
  const baseline='累计  基准';
  vi.mocked(api.prepareAnfWorkbook).mockResolvedValueOnce({sheets:[sheet('current'),sheet(baseline)]} as api.AnfInspection);
  vi.mocked(api.filterAnfWorkbook).mockResolvedValue({values:[{key:'s:selected',label:'选中分组',count:1}]} as api.AnfFilterValues);
  render(<AnfReviewPreparation {...props}/>);await inspect();
  fireEvent.click(screen.getByRole('checkbox',{name:'current'}));
  const basis=screen.getByLabelText('累计基准');
  expect(within(basis).queryByRole('option',{name:'current'})).toBeNull();
  fireEvent.change(basis,{target:{value:baseline}});
  expect((basis as HTMLSelectElement).value).toBe(baseline);
  fireEvent.click(screen.getByText('添加列筛选'));
  fireEvent.change(screen.getByLabelText('工作表'),{target:{value:baseline}});
  expect(within(screen.getByLabelText('筛选列')).getByRole('option',{name:'D · 分组'})).toBeTruthy();
  fireEvent.change(screen.getByLabelText('筛选列'),{target:{value:'3'}});
  fireEvent.click(screen.getByRole('button',{name:'读取可选值'}));
  await screen.findByRole('option',{name:'选中分组（1）'});
  expect(api.filterAnfWorkbook).toHaveBeenCalledWith(scope,expect.any(File),expect.objectContaining({sheet_name:baseline,column_index:3,price_flags:[]}),expect.any(AbortSignal),undefined,undefined);
});
it('原定时选择进入同一提交记录，排期未到点不提供员工机执行入口',async ()=>{
  vi.mocked(submissions.resumeAnfSubmission).mockImplementation(async()=>{
    pending={...pending!,phase:'COMPLETE',task_id:'fixture-task',execution_id:'fixture-execution',schedule_id:'schedule-1'};
    return {...task(),state:'SCHEDULED',schedule_id:'schedule-1',scheduled_for:'2035-01-02T02:00:00Z',schedule_status:'SCHEDULED'};
  });
  vi.mocked(readReviewCollection).mockResolvedValue({...task(),state:'SCHEDULED',module_id:'P4',revision:3,review_outcome:'UNKNOWN',collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'}} as never);
  render(<AnfReviewPreparation {...props} plannedTime="2035-01-02T10:00:00+08:00"/>);const source=await prepare();
  fireEvent.click(screen.getByRole('button',{name:'确认原表并创建任务'}));
  await screen.findByRole('region',{name:'本次复查任务'});
  expect(submissions.startAnfSubmission).toHaveBeenCalledWith(scope,source,expect.objectContaining({activity_id:'P123'}),'2035-01-02T02:00:00.000Z',expect.objectContaining({additive_checked:false}),undefined,expect.any(AbortSignal));
  expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
  expect(metadata.confirmAnfTaskMetadata).toHaveBeenCalledWith(scope,'key','fixture-execution',expect.any(AbortSignal));
});
it('模板必须重新读取原表并核对表头，带入规则后仍需本次范围预检',async()=>{
  const preparation={task_id:'stored',key:'key',employee_id:scope.employee_id,original_state:'VERIFIED' as const};
  vi.mocked(api.prepareAnfWorkbook).mockResolvedValueOnce({preparation,sheets:[sheet('current')]} as api.AnfInspection);
  vi.mocked(api.inspectAnfWorkbook).mockResolvedValueOnce({preparation,sheets:[sheet('current')],header_row:3} as api.AnfInspection);
  const preset={kind:'af-hco-review' as const,schema_version:1 as const,parameters:{activity_id:'P456',sheets:['current'],filters:[{sheet_name:'current',price_flags:['OTHER'],columns:[{column_index:3,values:['s:A']}]}],product_source:'DATA_QUERY' as const},column_headers:[{sheet_name:'current',column_index:3,label:'分组'}]};
  const save=vi.fn();render(<AnfReviewPreparation {...props} preset={preset} onSaveTemplate={save}/>);
  expect(api.prepareAnfWorkbook).not.toHaveBeenCalled();await inspect();
  expect((screen.getByLabelText('活动编号') as HTMLInputElement).value).toBe('P456');
  expect((screen.getByRole('checkbox',{name:'current'}) as HTMLInputElement).checked).toBe(true);
  expect((screen.getByRole('checkbox',{name:'OTHER（1）'}) as HTMLInputElement).checked).toBe(true);
  expect(screen.getByRole('button',{name:'确认原表并创建任务'}).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'核对原表范围'}));await screen.findByRole('region',{name:'原表范围预览'});
  fireEvent.click(screen.getByRole('button',{name:'保存为模板'}));
  expect(save).toHaveBeenCalledWith(preset);expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('表头行'),{target:{value:'3'}});
  fireEvent.click(screen.getByRole('button',{name:'读取原表'}));
  expect((await screen.findByRole('checkbox',{name:'current'}) as HTMLInputElement).checked).toBe(false);
  expect(screen.queryByRole('button',{name:'保存为模板'})).toBeNull();
  expect(screen.queryByText('添加列筛选')).toBeNull();
  expect(api.prepareAnfWorkbook).toHaveBeenCalledTimes(1);
});
it('新文件同一列已换表头，拒绝静默套用旧筛选',async()=>{
  const preset={kind:'af-hco-review' as const,schema_version:1 as const,parameters:{activity_id:'P456',sheets:['current'],filters:[{sheet_name:'current',price_flags:['RL'],columns:[{column_index:3,values:['s:A']}]}],product_source:'DATA_QUERY' as const},column_headers:[{sheet_name:'current',column_index:3,label:'旧表头'}]};
  render(<AnfReviewPreparation {...props} preset={preset}/>);await inspect();
  expect(await screen.findByRole('alert')).toHaveProperty('textContent','模板的工作表、标记或筛选列与本次原表不一致，请重新核对配置。');
  expect((screen.getByRole('checkbox',{name:'current'}) as HTMLInputElement).checked).toBe(false);expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
});
it('提交结果未知保留原journal，恢复只查同任务不另起新键',async ()=>{
  vi.mocked(submissions.resumeAnfSubmission).mockRejectedValueOnce(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'));
  render(<AnfReviewPreparation {...props}/>);await prepare();
  fireEvent.click(screen.getByRole('button',{name:'确认原表并创建任务'}));
  await screen.findByRole('alert');
  expect(pending).not.toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'核对并继续原任务'}));
  await screen.findByRole('link',{name:'打开员工机执行复查'});
  expect(submissions.startAnfSubmission).toHaveBeenCalledTimes(1);
  expect(submissions.resumeAnfSubmission).toHaveBeenCalledTimes(2);
});
it('任务名或提醒未核实前不能唤起执行或清除原任务',async ()=>{
  vi.mocked(metadata.confirmAnfTaskMetadata).mockRejectedValueOnce(new Error('原设置结果未知'));
  render(<AnfReviewPreparation {...props}/>);await prepare();
  fireEvent.click(screen.getByRole('button',{name:'确认原表并创建任务'}));
  await screen.findByText('原设置结果未知');
  expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
  expect(screen.getByRole('button',{name:'准备另一项复查'}).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'核对任务设置'}));
  await waitFor(()=>expect(metadata.confirmAnfTaskMetadata).toHaveBeenCalledTimes(2));
});
it('明确未保存的设置可重新登记同任务，不重新创建或清除原记录',async ()=>{
  vi.mocked(metadata.confirmAnfTaskMetadata).mockRejectedValueOnce(new TaskStepNotApplied('name','op'));
  render(<AnfReviewPreparation {...props}/>);await prepare();
  fireEvent.click(screen.getByRole('button',{name:'确认原表并创建任务'}));
  const retry=await screen.findByRole('button',{name:'重新登记任务名称'});
  expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
  fireEvent.click(retry);
  await screen.findByRole('link',{name:'打开员工机执行复查'});
  expect(metadata.renewUnappliedAnfMetadata).toHaveBeenCalledWith(scope,'key',expect.any(TaskStepNotApplied),expect.any(AbortSignal));
  expect(submissions.startAnfSubmission).toHaveBeenCalledTimes(1);
  expect(submissions.archiveCompletedAnfSubmission).not.toHaveBeenCalled();
});
it('原设置和执行均核实后保留提交历史并关闭创建表单，完整过程回原任务详情读取',async()=>{
  const done=vi.fn();render(<AnfReviewPreparation {...props} onSubmitted={done}/>);await prepare();
  fireEvent.click(screen.getByRole('button',{name:'确认原表并创建任务'}));
  await waitFor(()=>expect(done).toHaveBeenCalledTimes(1));
  expect(submissions.archiveCompletedAnfSubmission).toHaveBeenCalledWith(scope,{key:'key',task_id:'fixture-task',execution_id:'fixture-execution'});
  expect(metadata.confirmAnfTaskMetadata).toHaveBeenCalledTimes(1);
});
it('读回期间另一标签创建了新记录时，归档仍携带原标识且不能关闭或移除新记录',async()=>{
  let finish!:(value:never)=>void;
  vi.mocked(readReviewCollection).mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}));
  vi.mocked(submissions.archiveCompletedAnfSubmission).mockRejectedValueOnce(new Error('记录已变化'));
  const done=vi.fn();render(<AnfReviewPreparation {...props} onSubmitted={done}/>);await prepare();
  fireEvent.click(screen.getByRole('button',{name:'确认原表并创建任务'}));
  await waitFor(()=>expect(readReviewCollection).toHaveBeenCalled());
  pending={...pending!,key:'other-key',task_id:'other-task',execution_id:'other-execution'};
  finish({...task(),collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'}} as never);
  await screen.findByText('记录已变化');
  expect(submissions.archiveCompletedAnfSubmission).toHaveBeenCalledWith(scope,{key:'key',task_id:'fixture-task',execution_id:'fixture-execution'});
  expect(done).not.toHaveBeenCalled();expect(pending.key).toBe('other-key');
});

it('原草稿归档期间可选工作表和筛选列，但不能提前读取列值或提交',async()=>{
  const sheets=[sheet('current')];
  let done!:()=>void;
  vi.mocked(api.prepareAnfWorkbook).mockImplementationOnce((_scope,_file,_signal,onDraft)=>{
    onDraft!(sheets);
    return new Promise(resolve=>{done=()=>resolve({sheets} as api.AnfInspection);});
  });
  render(<AnfReviewPreparation {...props}/>);
  fireEvent.change(screen.getByLabelText('Excel 原表'),{target:{files:[new File(['sheet'],'source.xlsx')]}});
  expect(api.prepareAnfWorkbook).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'读取原表'}));
  fireEvent.click(await screen.findByRole('checkbox',{name:'current'}));
  fireEvent.click(screen.getByText('添加列筛选'));
  fireEvent.change(screen.getByLabelText('工作表'),{target:{value:'current'}});
  fireEvent.change(screen.getByLabelText('筛选列'),{target:{value:'3'}});
  const load=screen.getByRole('button',{name:'读取可选值'}) as HTMLButtonElement;
  expect(screen.getByText(/原表正在归档/)).toBeTruthy();
  expect(screen.getByText(/原表正在归档/).textContent).not.toContain('价格标记');
  expect(load.disabled).toBe(true);
  expect((screen.getByRole('button',{name:'核对原表范围'}) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button',{name:'确认原表并创建任务'}) as HTMLButtonElement).disabled).toBe(true);
  await act(async()=>done());
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(load.disabled).toBe(false);
  expect((screen.getByLabelText('筛选列') as HTMLSelectElement).value).toBe('3');
  expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
});

it('补传失败后重读不会引用已失效的工作表',async()=>{
  let fail!:()=>void;
  vi.mocked(api.prepareAnfWorkbook).mockImplementationOnce((_scope,_file,_signal,onDraft)=>{
    onDraft!([sheet('old')]);
    return new Promise((_,reject)=>{fail=()=>reject(new Error('归档异常'));});
  }).mockResolvedValueOnce({sheets:[sheet('new')]} as api.AnfInspection);
  render(<AnfReviewPreparation {...props}/>);
  fireEvent.change(screen.getByLabelText('Excel 原表'),{target:{files:[new File(['sheet'],'source.xlsx')]}});
  fireEvent.click(screen.getByRole('button',{name:'读取原表'}));
  fireEvent.click(await screen.findByRole('checkbox',{name:'old'}));
  await act(async()=>fail());
  expect(screen.getByRole('alert').textContent).toContain('归档异常');
  fireEvent.click(screen.getByRole('button',{name:'读取原表'}));
  expect(await screen.findByRole('checkbox',{name:'new'})).toBeTruthy();
  expect(screen.queryByText('添加列筛选')).toBeNull();
});

const computer={revoked:false,redeemed:true,employee_id:scope.employee_id,binding_id:'b'.repeat(32),resource_id:'a'.repeat(32),
  resource_generation:3,device_name:'工作电脑',expires_at:'2040-01-02T02:00:00Z'};
const prepareComputer=(items=[computer])=>{
  const preparation={task_id:'fixture-task',key:'key',employee_id:scope.employee_id,original_state:'VERIFIED' as const};
  vi.mocked(api.previewAnfWorkbook).mockResolvedValueOnce({preparation,additive_checked:false,sheets:[]} as unknown as api.AnfPreview);
  vi.mocked(submissions.startAnfSubmission).mockImplementationOnce(async()=>{
    pending={...journal(),task_id:preparation.task_id};return pending;
  });
  vi.mocked(coreRequest).mockImplementation(async (path,options)=>{
    if(path==='/me')return {employee_id:scope.employee_id,status:'ACTIVE'};
    if(path==='/me/platform-tasks/fixture-execution')return {...task(),module_id:'P4'};
    if(path==='/me/device-bindings')return {items};
    if(path==='/automation/my-review-starts')return options?.body;
    throw new Error('unexpected request');
  });
};
const uploadBrowserFile=async()=>{
  const preparation={task_id:'fixture-task',key:'key',employee_id:scope.employee_id,original_state:'VERIFIED' as const};
  const source={scope:{...scope,brand:'ANF' as const},standard_sha256:'b'.repeat(64),file_name:'source.xlsx',file_size:5,preparation};
  vi.mocked(api.prepareAnfWorkbook).mockResolvedValueOnce({...source,sheets:[{...sheet('current'),price_flag_options:[{value:'RL',count:1}]}]});
  vi.mocked(api.previewAnfWorkbook).mockResolvedValueOnce({...source,preview_sha256:'a'.repeat(64),additive_checked:false,sheets:[]});
  vi.mocked(submissions.startAnfSubmission).mockImplementationOnce(async()=>{
    pending={...journal(),task_id:preparation.task_id,execution_device:'browser'};return pending;
  });
  vi.mocked(submissions.resumeAnfSubmission).mockImplementation(async()=>{
    pending={...pending!,phase:'COMPLETE',task_id:'fixture-task',execution_id:'fixture-execution'};
    return {...task(),execution_device:'browser' as const};
  });
  const file=new File(['sheet'],'source.xlsx');
  fireEvent.change(screen.getByLabelText('Excel 原表'),{target:{files:[file]}});
  await screen.findByText(/已选 current/);
  fireEvent.change(screen.getByLabelText('活动编号'),{target:{value:'P33660'}});
  return file;
};
it.each([
  {template:false,scheduled:false,flags:[],time:''},
  {template:false,scheduled:true,flags:['RL'],time:'12/17-12/19'},
  {template:true,scheduled:false,flags:['OTHER'],time:'待定'},
  {template:true,scheduled:true,flags:[],time:'12/17-12/19'},
])('员工机不支持的范围须本人切换插件，保留已核实的原表、模板条件和计划，并按同一预览提交 $template $scheduled',async({template,scheduled,flags,time})=>{
  const actual=await vi.importActual<typeof submissions>('../api/anfReviewSubmission');
  const due=scheduled?'2035-01-02T02:00:00.000Z':null;
  const prep={task_id:'fixture-task',key:'key',employee_id:scope.employee_id,original_state:'VERIFIED' as const};
  vi.stubGlobal('crypto',webcrypto);
  onTestFinished(()=>{vi.unstubAllGlobals();});
  const file=new File(['sheet'],workbook.file_name);
  Object.defineProperty(file,'arrayBuffer',{value:async()=>new TextEncoder().encode('sheet').buffer});
  const original=await api.describeAnfFile(file);
  const columns=template?[{column_index:3,values:['s:A']}]:[];
  const parameters={activity_id:'P123',sheets:['current'],filters:[{sheet_name:'current',price_flags:flags,columns}],product_source:'DATA_QUERY' as const};
  const preset=template?{kind:'af-hco-review' as const,schema_version:1 as const,parameters,
    column_headers:[{sheet_name:'current',column_index:3,label:'分组'}]}:undefined;
  const preview={...workbook,standard_sha256:original.sha256,preparation:prep,preview_sha256:'a'.repeat(64),additive_checked:false,sheets:[{
    sheet_name:'current',data_rows:2,brand_rows:2,matched_rows:1,unique_count:1,is_baseline:false,
    periods:time?[{value:time,count:1}]:[],price_flags:flags,
    applied_filters:template?[{column_index:3,header:'分组',values:[{key:'s:A',label:'A'}]}]:[],
  }]};
  vi.mocked(api.prepareAnfWorkbook).mockResolvedValueOnce({...workbook,standard_sha256:original.sha256,preparation:prep,sheets:[sheet('current')]});
  vi.mocked(api.previewAnfWorkbook).mockResolvedValueOnce(preview);
  const done=vi.fn();
  render(<AnfReviewPreparation {...props} device="computer" preset={preset} plannedTime={due} onSubmitted={done}/>);
  const source=await inspect(file);
  if(!template){
    fireEvent.click(screen.getByRole('checkbox',{name:'current'}));
    if(flags.length)fireEvent.click(screen.getByLabelText('RL（1）'));
    fireEvent.change(screen.getByLabelText('活动编号'),{target:{value:'P123'}});
  }
  fireEvent.click(screen.getByRole('button',{name:'核对原表范围'}));
  const warning=await screen.findByRole('alert');
  expect(warning.textContent).toContain('请在执行设备选择浏览器插件，员工机不支持');
  if(!flags.length)expect(warning.textContent).toContain('未选 Price Flag');
  if(time)expect(warning.textContent).toContain('促销生效时间');
  expect(screen.queryByRole('group',{name:'员工机执行'})).toBeNull();
  expect(screen.getByRole('button',{name:'确认原表并创建任务'}).hasAttribute('disabled')).toBe(true);
  create();
  expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
  expect(coreRequest).not.toHaveBeenCalled();
  const devices=within(screen.getByRole('group',{name:'执行设备'}));
  fireEvent.click(devices.getByLabelText('浏览器插件'));
  await screen.findByText(/浏览器插件已连接/);
  fireEvent.click(devices.getByLabelText('员工机'));
  expect(screen.getByRole('button',{name:'确认原表并创建任务'}).hasAttribute('disabled')).toBe(true);
  fireEvent.click(devices.getByLabelText('浏览器插件'));
  await screen.findByText(/浏览器插件已连接/);
  expect(screen.queryByRole('alert')).toBeNull();
  expect((screen.getByLabelText('Excel 原表') as HTMLInputElement).files?.[0]).toBe(source);
  expect(api.prepareAnfWorkbook).toHaveBeenCalledOnce();
  expect(api.previewAnfWorkbook).toHaveBeenCalledOnce();
  const store='ops-anf-review:'+JSON.stringify([scope.employee_id,scope.brand_id,scope.application_id,scope.shop_id]);
  const record='ops-anf-workbook:'+api.anfCanonical(scope);
  const cookie=vi.spyOn(document,'cookie','get').mockReturnValue('__Host-ops-core-csrf=synthetic');
  onTestFinished(()=>{localStorage.removeItem(store);localStorage.removeItem(record);cookie.mockRestore();});
  localStorage.setItem(record,JSON.stringify({scope,key:prep.key,preparation:prep,file:original,attempted:true}));
  vi.stubGlobal('navigator',{locks:{request:(_name:string,_options:unknown,action:(lock:object)=>unknown)=>action({})}});
  vi.mocked(submissions.startAnfSubmission).mockImplementation(actual.startAnfSubmission);
  vi.mocked(metadata.prepareAnfTaskMetadata).mockImplementation(async()=>{
    vi.mocked(metadata.readAnfTaskMetadata).mockReturnValue(meta);
    return meta;
  });
  vi.mocked(submissions.resumeAnfSubmission).mockImplementation(actual.resumeAnfSubmission);
  vi.mocked(submissions.getPendingAnfSubmission).mockImplementation(actual.getPendingAnfSubmission);
  const frozen={...scope,task_id:prep.task_id,tool:'anf',operation:'activity_review',brand:'ANF',pilot:1,execution_contract:'af-hco-review-v1',
    standard_sha256:original.sha256,parameters,state:'PREPARED',revision:1,execution_device:'browser',
    file_archive:{state:'PENDING',inputs:{state:'VERIFIED',files:[{...original,object_id:'original',role:'frozen_plan_source',
      mime:'application/octet-stream',operation_id:'original-op',file_id:'original-file'}]},output:{state:'NOT_STAGED',files:[]}}};
  const executed={...frozen,browser_handoff:'registered',revision:2,execution_id:'fixture-execution',state:due?'SCHEDULED':'QUEUED',
    ...(due?{schedule_id:'schedule-1',scheduled_for:due,schedule_status:'SCHEDULED'}:{})};
  const fetcher=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(frozen))).mockResolvedValueOnce(new Response(JSON.stringify(executed)));
  vi.stubGlobal('fetch',fetcher);
  create();
  await waitFor(()=>expect(done).toHaveBeenCalledOnce());
  expect(submissions.startAnfSubmission).toHaveBeenCalledWith(scope,source,expect.objectContaining({filters:parameters.filters}),due??undefined,preview,'browser',expect.any(AbortSignal));
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[0][0]).toContain('/workbook-preparations/fixture-task/freeze');
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({parameters,preview_sha256:preview.preview_sha256,execution_device:'browser'});
  expect(fetcher.mock.calls[1][0]).toContain(due?'/fixture-task/schedule':'/fixture-task/dispatch');
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({...(due?{due_at:due}:{}),
    browser_setup:{display_name:props.taskName,notification:null}});
  expect(metadata.confirmAnfTaskMetadata).not.toHaveBeenCalled();
  expect(registerBrowserStart).not.toHaveBeenCalled();
  expect(vi.mocked(coreRequest).mock.calls.some(([path,options])=>path==='/me/device-bindings'||options?.method==='POST')).toBe(false);
});
it('仅有空时段且已选 Price Flag 可按原员工机路径提交',async()=>{
  vi.mocked(api.previewAnfWorkbook).mockResolvedValueOnce({...workbook,additive_checked:false,sheets:[{
    sheet_name:'current',data_rows:2,brand_rows:2,matched_rows:1,unique_count:1,is_baseline:false,
    periods:[{value:'',count:1}],price_flags:['RL'],applied_filters:[]
  }]});
  render(<AnfReviewPreparation {...props} device="computer"/>);
  const source=await prepare();
  expect(screen.queryByRole('group',{name:'执行设备'})).toBeNull();
  create();
  await screen.findByRole('link',{name:'打开员工机执行复查'});
  expect(submissions.startAnfSubmission).toHaveBeenCalledWith(scope,source,expect.objectContaining({
    filters:[{sheet_name:'current',price_flags:['RL'],columns:[]}]}),undefined,expect.any(Object),undefined,expect.any(AbortSignal));
  expect(registerBrowserStart).not.toHaveBeenCalled();
});

it.each(['PENDING','UNKNOWN','COMMITTED','查询失败'] as const)('新建前核对本人操作，%s 时不派发，解除后用原表只提交一次',async state=>{
  const done=vi.fn();
  render(<AnfReviewPreparation {...props} device="browser" onSubmitted={done}/>);
  const file=await uploadBrowserFile();
  const receipt:OperationReceipt={
    operation_id:crypto.randomUUID(),operation_type:'execution.display-name.update',state:'NOT_APPLIED',
    acknowledgement_state:'UNACKNOWLEDGED',acknowledgement_mode:null,available_acknowledgement_mode:null,
    acknowledgement_reason:null,acknowledged_at:null,acknowledged_by:null,
    created_at:'2026-12-18T00:00:00Z',updated_at:'2026-12-18T00:00:00Z',
  };
  if(state==='查询失败')vi.mocked(openOperations).mockRejectedValueOnce(new ApiError(503,'SERVICE_UNAVAILABLE'));
  else vi.mocked(openOperations).mockResolvedValueOnce([{...receipt,state}]);
  create();
  expect((await screen.findByRole('alert')).textContent).toMatch(state==='查询失败'?/暂时无法核对/:/我的操作/);
  if(state!=='查询失败')expect(screen.getByRole('link',{name:'我的操作'}).getAttribute('href')).toBe('/operations');
  expect(openOperations).toHaveBeenCalledWith(scope.employee_id,expect.any(AbortSignal));
  expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
  expect(submissions.resumeAnfSubmission).not.toHaveBeenCalled();
  expect(metadata.prepareAnfTaskMetadata).not.toHaveBeenCalled();
  expect(registerBrowserStart).not.toHaveBeenCalled();
  expect(done).not.toHaveBeenCalled();
  vi.mocked(openOperations).mockResolvedValueOnce([{...receipt,operation_id:crypto.randomUUID()}]);
  create();
  await waitFor(()=>expect(done).toHaveBeenCalledOnce());
  expect(openOperations).toHaveBeenCalledTimes(2);
  expect(submissions.startAnfSubmission).toHaveBeenCalledOnce();
  expect(vi.mocked(submissions.startAnfSubmission).mock.calls[0][1]).toBe(file);
  expect(submissions.resumeAnfSubmission).toHaveBeenCalledOnce();
  expect(registerBrowserStart).toHaveBeenCalledOnce();
});
it('派发成功后保存名称遇到操作占用，核对我的操作后沿原执行号登记，不再派发',async()=>{
  const actual=await vi.importActual<typeof submissions>('../api/anfReviewSubmission');
  const done=vi.fn();
  render(<AnfReviewPreparation {...props} device="browser" onSubmitted={done}/>);
  await uploadBrowserFile();
  const store='ops-anf-review:'+JSON.stringify([scope.employee_id,scope.brand_id,scope.application_id,scope.shop_id]);
  onTestFinished(()=>{localStorage.removeItem(store);vi.unstubAllGlobals();});
  vi.stubGlobal('navigator',{locks:{request:(_name:string,_options:unknown,action:(lock:object)=>unknown)=>action({})}});
  const source=journal().file;
  vi.spyOn(api,'describeAnfFile').mockResolvedValue(source);
  vi.spyOn(api,'assertCurrentAnfPreparation').mockImplementation(()=>{});
  vi.mocked(submissions.startAnfSubmission).mockReset().mockImplementation(actual.startAnfSubmission);
  vi.mocked(metadata.prepareAnfTaskMetadata).mockImplementation(async()=>{
    vi.mocked(metadata.readAnfTaskMetadata).mockReturnValue(meta);
    return meta;
  });
  vi.mocked(submissions.resumeAnfSubmission).mockImplementation(actual.resumeAnfSubmission);
  vi.mocked(submissions.getPendingAnfSubmission).mockImplementation(actual.getPendingAnfSubmission);
  const frozen=()=>({...task(),revision:1,state:'PREPARED',execution_id:undefined,execution_device:'browser',
    parameters:actual.getPendingAnfSubmission(scope)!.body.parameters,standard_sha256:source.sha256,
    file_archive:{inputs:{state:'VERIFIED',files:[{...source,object_id:'original',role:'frozen_plan_source'}]}}} as unknown as api.AnfTask);
  const dispatched=()=>({...frozen(),revision:2,state:'QUEUED',execution_id:'fixture-execution'});
  const freeze=vi.spyOn(api,'freezeAnfWorkbook').mockImplementation(async()=>frozen());
  const dispatch=vi.spyOn(api,'dispatchAnfTask').mockImplementation(async()=>dispatched());
  vi.spyOn(api,'lookupAnfPreparation').mockImplementation(async()=>dispatched());
  vi.mocked(api.readAnfTask).mockImplementation(async()=>dispatched());
  vi.mocked(metadata.readAnfTaskMetadata).mockReturnValueOnce(null).mockReturnValue(meta);
  vi.mocked(metadata.confirmAnfTaskMetadata).mockRejectedValueOnce(new ApiError(409,'OPERATION_GATE_OCCUPIED'));
  create();
  expect((await screen.findByRole('link',{name:'我的操作'})).getAttribute('href')).toBe('/operations');
  expect(screen.getByRole('alert').textContent).toContain('任务已创建');
  expect(actual.getPendingAnfSubmission(scope)?.execution_id).toBe('fixture-execution');
  expect(registerBrowserStart).not.toHaveBeenCalled();
  expect(done).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'核对自动执行登记'}));
  await waitFor(()=>expect(done).toHaveBeenCalledOnce());
  expect(openOperations).toHaveBeenCalledOnce();
  expect(submissions.startAnfSubmission).toHaveBeenCalledOnce();
  expect(freeze).toHaveBeenCalledOnce();
  expect(dispatch).toHaveBeenCalledOnce();
  expect(metadata.prepareAnfTaskMetadata).toHaveBeenCalledOnce();
  expect(vi.mocked(metadata.confirmAnfTaskMetadata).mock.calls.map(([,key,id])=>[key,id]))
    .toEqual([['key','fixture-execution'],['key','fixture-execution']]);
  expect(registerBrowserStart).toHaveBeenCalledOnce();
  expect(registerBrowserStart).toHaveBeenCalledWith(scope,expect.objectContaining({execution_id:'fixture-execution'}),props.taskName,expect.any(AbortSignal));
});
it.each([null,'2035-01-02T02:00:00Z'])('插件沿用正式建单、原名称和提醒，登记前核实执行记录 %s',async plannedTime=>{
  const done=vi.fn(),notification={enabled:true as const,kind:'person' as const,recipient_id:crypto.randomUUID(),include_result:true as const};
  render(<AnfReviewPreparation {...props} device="browser" plannedTime={plannedTime} notification={notification} onSubmitted={done}/>);
  const file=await uploadBrowserFile();
  expect(coreRequest).not.toHaveBeenCalled();
  expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
  create();
  await waitFor(()=>expect(done).toHaveBeenCalledTimes(1));
  expect(submissions.startAnfSubmission).toHaveBeenCalledWith(scope,file,expect.objectContaining({activity_id:'P33660'}),plannedTime?new Date(plannedTime).toISOString():undefined,expect.any(Object),'browser',expect.any(AbortSignal));
  expect(metadata.prepareAnfTaskMetadata).toHaveBeenCalledWith(scope,'key',props.taskName,notification);
  expect(metadata.confirmAnfTaskMetadata).toHaveBeenCalledWith(scope,'key','fixture-execution',expect.any(AbortSignal),expect.any(Function));
  expect(registerBrowserStart).toHaveBeenCalledWith(scope,expect.objectContaining({task_id:'fixture-task',execution_id:'fixture-execution'}),props.taskName,expect.any(AbortSignal));
  expect(vi.mocked(metadata.confirmAnfTaskMetadata).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(registerBrowserStart).mock.invocationCallOrder[0]);
  expect(vi.mocked(readReviewCollection).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(registerBrowserStart).mock.invocationCallOrder[0]);
  expect(vi.mocked(coreRequest).mock.calls.some(([path,options])=>path==='/me/device-bindings'||options?.method==='POST')).toBe(false);
});
it.each(['定时','立即','失权','冻结待确认','排期待确认','原单变化','冻结回执延迟','原单一直是草稿','等待中失权'])('插件写入遇到重新核权，原单只查回已发送的步骤：%s',async outcome=>{
  const actual=await vi.importActual<typeof submissions>('../api/anfReviewSubmission');
  const immediate=outcome==='立即'||outcome==='冻结回执延迟';
  const due=immediate?null:'2035-01-02T02:00:00.000Z';
  const done=vi.fn(), setup={...props,device:'browser' as const,plannedTime:due,onSubmitted:done};
  const view=render(<AnfReviewPreparation {...setup}/>);
  await uploadBrowserFile();
  const store='ops-anf-review:'+JSON.stringify([scope.employee_id,scope.brand_id,scope.application_id,scope.shop_id]);
  onTestFinished(()=>{localStorage.removeItem(store);vi.unstubAllGlobals();});
  vi.stubGlobal('navigator',{locks:{request:(_name:string,_options:unknown,action:(lock:object)=>unknown)=>action({})}});
  const source={name:'source.xlsx',size:5,sha256:'b'.repeat(64)};
  vi.spyOn(api,'describeAnfFile').mockResolvedValue(source);
  vi.spyOn(api,'assertCurrentAnfPreparation').mockImplementation(()=>{});
  vi.mocked(submissions.startAnfSubmission).mockReset().mockImplementation(actual.startAnfSubmission);
  vi.mocked(metadata.prepareAnfTaskMetadata).mockImplementation(async()=>{
    vi.mocked(metadata.readAnfTaskMetadata).mockReturnValue(meta);
    return meta;
  });
  vi.mocked(submissions.resumeAnfSubmission).mockImplementation(actual.resumeAnfSubmission);
  vi.mocked(submissions.getPendingAnfSubmission).mockImplementation(actual.getPendingAnfSubmission);
  const prepared=()=>({...task(),revision:1,state:'PREPARED',execution_id:undefined,execution_device:'browser',
    parameters:actual.getPendingAnfSubmission(scope)!.body.parameters,standard_sha256:source.sha256,
    file_archive:{inputs:{state:'VERIFIED',files:[{...source,object_id:'original',role:'frozen_plan_source'}]}}} as unknown as api.AnfTask);
  const completed=()=>({...prepared(),revision:2,state:due?'SCHEDULED':'QUEUED',execution_id:'fixture-execution',
    ...(due?{schedule_id:'schedule-1',scheduled_for:due}:{})} as api.AnfTask);
  const attempts:AbortSignal[]=[];
  function inFlight(signal:AbortSignal) {
    attempts.push(signal);
    return new Promise<api.AnfTask>((_,reject)=>signal.addEventListener('abort',()=>reject(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'))));
  }
  const freeze=vi.spyOn(api,'freezeAnfWorkbook').mockImplementation((_s,_p,_ref,signal)=>inFlight(signal));
  const recover=vi.spyOn(api,'readAnfWorkbookFreeze').mockImplementation(async()=>{
    if(outcome==='冻结待确认')throw new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN');
    if(outcome==='原单一直是草稿'||outcome==='等待中失权')return null;
    return prepared();
  });
  if(outcome==='冻结回执延迟')recover.mockResolvedValueOnce(null);
  const schedule=vi.spyOn(api,'scheduleAnfTask').mockImplementation((_s,_task,_due,signal)=>inFlight(signal));
  const dispatch=vi.spyOn(api,'dispatchAnfTask').mockImplementation((_s,_task,signal)=>inFlight(signal));
  const lookup=vi.spyOn(api,'lookupAnfPreparation').mockImplementation(async()=>outcome==='排期待确认'?prepared():completed());
  vi.mocked(api.readAnfTask).mockImplementation(async()=>outcome==='排期待确认'?prepared():completed());
  create();
  await waitFor(()=>expect(freeze).toHaveBeenCalledOnce());
  await act(async()=>view.rerender(<AnfReviewPreparation {...setup} suspended/>));
  expect(attempts[0].aborted).toBe(true);
  expect(recover).not.toHaveBeenCalled();
  if(outcome==='失权'){
    await act(async()=>view.unmount());
    expect(recover).not.toHaveBeenCalled();
  } else {
    if(outcome==='原单变化') localStorage.setItem(store,JSON.stringify({...actual.getPendingAnfSubmission(scope),scheduled_for:'2035-01-03T02:00:00.000Z'}));
    view.rerender(<AnfReviewPreparation {...setup}/>);
    if(outcome==='等待中失权'){
      await waitFor(()=>expect(recover).toHaveBeenCalledOnce());
      await act(async()=>view.unmount());
      await new Promise(resolve=>setTimeout(resolve,650));
      expect(recover).toHaveBeenCalledOnce();
    } else if(outcome==='原单一直是草稿'){
      await screen.findByText(/结果待确认.*核对并继续原任务/,{},{timeout:6000});
      expect(recover).toHaveBeenCalledTimes(4);
    } else if(outcome==='原单变化'||outcome==='冻结待确认'){
      await screen.findByText(/结果待确认.*核对并继续原任务/);
      expect(recover).toHaveBeenCalledTimes(outcome==='原单变化'?0:1);
    } else {
      await waitFor(()=>expect(attempts).toHaveLength(2),{timeout:2500});
      if(outcome==='冻结回执延迟'){
        expect(recover).toHaveBeenCalledTimes(2);
        expect(recover.mock.calls[1].slice(0,2)).toEqual(recover.mock.calls[0].slice(0,2));
      }
      await act(async()=>view.rerender(<AnfReviewPreparation {...setup} suspended/>));
      expect(attempts[1].aborted).toBe(true);
      expect(lookup).not.toHaveBeenCalled();
      if(outcome==='排期待确认'){vi.useFakeTimers();onTestFinished(()=>{vi.useRealTimers();});}
      view.rerender(<AnfReviewPreparation {...setup}/>);
      if(outcome==='排期待确认'){
        await act(async()=>{await vi.advanceTimersByTimeAsync(21000);});
        expect(screen.getByText(/结果待确认.*核对并继续原任务/)).toBeTruthy();
      }
      else await waitFor(()=>expect(done).toHaveBeenCalledOnce());
      expect(lookup).toHaveBeenCalledWith(scope,'key',expect.any(AbortSignal));
      expect(api.readAnfTask).toHaveBeenCalledWith(scope,'fixture-task',expect.any(AbortSignal));
    }
  }
  const confirmed=outcome==='定时'||immediate;
  expect(freeze).toHaveBeenCalledOnce();
  expect(submissions.startAnfSubmission).toHaveBeenCalledOnce();
  expect(schedule).toHaveBeenCalledTimes(outcome==='定时'||outcome==='排期待确认'?1:0);
  expect(dispatch).toHaveBeenCalledTimes(immediate?1:0);
  expect(metadata.confirmAnfTaskMetadata).toHaveBeenCalledTimes(confirmed?1:0);
  expect(registerBrowserStart).toHaveBeenCalledTimes(confirmed?1:0);
  expect(done).toHaveBeenCalledTimes(confirmed?1:0);
},10000);
it.each(['恢复授权','失权卸载'])('插件建单后读回执行记录遇到重新核权，等待核权再决定是否登记：%s',async outcome=>{
  let finish!:(value:never)=>void;
  vi.mocked(readReviewCollection).mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}));
  const done=vi.fn(), setup={...props,device:'browser' as const,onSubmitted:done};
  const view=render(<AnfReviewPreparation {...setup}/>);
  await uploadBrowserFile();
  create();
  await waitFor(()=>expect(readReviewCollection).toHaveBeenCalledOnce());
  const signal=vi.mocked(readReviewCollection).mock.calls[0][2]!;
  view.rerender(<AnfReviewPreparation {...setup} suspended/>);
  expect(signal.aborted).toBe(false);
  await act(async()=>finish({...task(),collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'}} as never));
  expect(registerBrowserStart).not.toHaveBeenCalled();
  expect(submissions.archiveCompletedAnfSubmission).not.toHaveBeenCalled();
  expect(done).not.toHaveBeenCalled();
  if(outcome==='失权卸载'){
    await act(async()=>view.unmount());
    expect(signal.aborted).toBe(true);
    expect(registerBrowserStart).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    return;
  }
  view.rerender(<AnfReviewPreparation {...setup}/>);
  await waitFor(()=>expect(done).toHaveBeenCalledOnce());
  expect(submissions.startAnfSubmission).toHaveBeenCalledOnce();
  expect(submissions.resumeAnfSubmission).toHaveBeenCalledOnce();
  expect(metadata.confirmAnfTaskMetadata).toHaveBeenCalledOnce();
  expect(readReviewCollection).toHaveBeenCalledOnce();
  expect(registerBrowserStart).toHaveBeenCalledOnce();
  expect(registerBrowserStart).toHaveBeenCalledWith(scope,expect.objectContaining({task_id:'fixture-task',execution_id:'fixture-execution'}),props.taskName,signal);
});
it.each(['原单恢复','失权','另一页替换原单'])('派发后核权期间不写名称或提醒，核对后只继续同一单 %s',async scenario=>{
  const done=vi.fn(),write=vi.fn(),setup={...props,device:'browser' as const,onSubmitted:done};
  const view=render(<AnfReviewPreparation {...setup}/>);
  await uploadBrowserFile();
  let proceed!:()=>void;
  const lookup=new Promise<void>(resolve=>{proceed=resolve;});
  vi.mocked(metadata.confirmAnfTaskMetadata).mockImplementationOnce(async(_scope,_key,_id,signal,check)=>{
    await lookup;
    await check!();
    signal.throwIfAborted();
    write();
    return meta;
  });
  create();
  await waitFor(()=>expect(metadata.confirmAnfTaskMetadata).toHaveBeenCalledOnce());
  view.rerender(<AnfReviewPreparation {...setup} suspended/>);
  await act(async()=>proceed());
  expect(write).not.toHaveBeenCalled();
  expect(registerBrowserStart).not.toHaveBeenCalled();
  if(scenario==='另一页替换原单')pending={...pending!,execution_id:'another'};
  if(scenario==='失权')await act(async()=>view.unmount());
  else await act(async()=>view.rerender(<AnfReviewPreparation {...setup}/>));
  const count=scenario==='原单恢复'?1:0;
  expect(write).toHaveBeenCalledTimes(count);
  expect(registerBrowserStart).toHaveBeenCalledTimes(count);
  expect(done).toHaveBeenCalledTimes(count);
  expect(submissions.startAnfSubmission).toHaveBeenCalledOnce();
});
it('登记请求在途时核权，不补发且恢复后只归档一次',async()=>{
  const done=vi.fn(),setup={...props,device:'browser' as const,onSubmitted:done};
  const view=render(<AnfReviewPreparation {...setup}/>);
  await uploadBrowserFile();
  let resolve!:()=>void;
  vi.mocked(registerBrowserStart).mockReturnValueOnce(new Promise<void>(r=>{resolve=r;}));
  create();
  await waitFor(()=>expect(registerBrowserStart).toHaveBeenCalledOnce());
  view.rerender(<AnfReviewPreparation {...setup} suspended/>);
  await act(async()=>resolve());
  expect(done).not.toHaveBeenCalled();
  view.rerender(<AnfReviewPreparation {...setup}/>);
  await waitFor(()=>expect(done).toHaveBeenCalledOnce());
  expect(registerBrowserStart).toHaveBeenCalledOnce();
  expect(submissions.archiveCompletedAnfSubmission).toHaveBeenCalledOnce();
});
it.each(['COMPLETED','CANCELLED','FAILED'])('原单已结束则只归档，不重发设置或执行 %s',async state=>{
  render(<AnfReviewPreparation {...props} device="browser"/>);
  await uploadBrowserFile();
  vi.mocked(submissions.resumeAnfSubmission).mockImplementationOnce(async()=>{
    pending={...pending!,task_id:'fixture-task',execution_id:'fixture-execution',phase:'COMPLETE'};
    return {...task(),execution_device:'browser' as const,state};
  });
  create();
  await screen.findByText(/原任务已结束/);
  expect(submissions.archiveCompletedAnfSubmission).toHaveBeenCalledOnce();
  expect(metadata.confirmAnfTaskMetadata).not.toHaveBeenCalled();
  expect(registerBrowserStart).not.toHaveBeenCalled();
});
it('尚未连上插件说明等待和恢复办法，不误报已接单或跳过任务设置',async()=>{
  vi.mocked(checkBrowserPlugin).mockResolvedValueOnce(false);
  render(<AnfReviewPreparation {...props} device="browser"/>);
  expect(await screen.findByText(/暂未连接浏览器插件，登记成功后才能接单/)).toBeTruthy();
  expect(screen.getByRole('link',{name:'下载浏览器插件'}).getAttribute('href')).toBe('/downloads');
  expect(screen.queryByText(/已接单/)).toBeNull();
  expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
});
it('旧版回执缺少执行设备时不得改派员工机或登记插件',async()=>{
  const done=vi.fn();
  render(<AnfReviewPreparation {...props} device="browser" onSubmitted={done}/>);
  await uploadBrowserFile();
  vi.mocked(submissions.resumeAnfSubmission).mockResolvedValueOnce(task());
  create();
  await screen.findByText(/原任务的执行设备不一致/);
  expect(done).not.toHaveBeenCalled();
  expect(registerBrowserStart).not.toHaveBeenCalled();
  expect(coreRequest).not.toHaveBeenCalled();
  expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
});
it.each(['已取得执行号','派发回执待查'])('选择员工机进入时按原插件任务恢复，%s 不受新建预检阻拦，使用原任务名称',async outcome=>{
  const done=vi.fn();
  pending={...journal(),phase:outcome==='已取得执行号'?'COMPLETE':'DISPATCH_PENDING',task_id:'fixture-task',
    ...(outcome==='已取得执行号'?{execution_id:'fixture-execution'}:{}),execution_device:'browser',
    attempted:{create:true,upload:true,dispatch:outcome==='派发回执待查'}};
  vi.mocked(openOperations).mockRejectedValue(new ApiError(503,'SERVICE_UNAVAILABLE'));
  vi.mocked(metadata.readAnfTaskMetadata).mockReturnValue(meta);
  vi.mocked(submissions.resumeAnfSubmission).mockImplementationOnce(async()=>{
    pending={...pending!,phase:'COMPLETE',execution_id:'fixture-execution'};
    return {...task(),execution_device:'browser'};
  });
  render(<AnfReviewPreparation {...props} device="computer" taskName="另一任务" onSubmitted={done}/>);
  await screen.findByText(/上次提交结果待确认/);
  vi.spyOn(api,'describeAnfFile').mockResolvedValueOnce(pending.file);
  fireEvent.change(screen.getByLabelText('Excel 原表'),{target:{files:[new File(['sheet'],'source.xlsx')]}});
  await waitFor(()=>expect((screen.getByRole('button',{name:'核对并继续原任务'}) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button',{name:'核对并继续原任务'}));
  await waitFor(()=>expect(done).toHaveBeenCalledOnce());
  expect(registerBrowserStart).toHaveBeenCalledWith(scope,expect.objectContaining({task_id:'fixture-task'}),props.taskName,expect.any(AbortSignal));
  expect(openOperations).not.toHaveBeenCalled();
  expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
  expect(metadata.prepareAnfTaskMetadata).not.toHaveBeenCalled();
  expect(writes()).toHaveLength(0);
});
it('插件登记回执未确认，只核对原任务，不重复建单或切换员工机',async()=>{
  const done=vi.fn();
  vi.mocked(registerBrowserStart).mockRejectedValueOnce(new Error('登记结果待确认'));
  render(<AnfReviewPreparation {...props} device="browser" onSubmitted={done}/>);
  await uploadBrowserFile();
  create();
  await screen.findByText('登记结果待确认');
  expect(done).not.toHaveBeenCalled();
  expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'核对自动执行登记'}));
  await waitFor(()=>expect(done).toHaveBeenCalledTimes(1));
  expect(submissions.startAnfSubmission).toHaveBeenCalledTimes(1);
  expect(registerBrowserStart).toHaveBeenCalledTimes(2);
});
const writes=()=>vi.mocked(coreRequest).mock.calls.filter(([,options])=>options?.method==='POST');
const create=()=>fireEvent.click(screen.getByRole('button',{name:'确认原表并创建任务'}));
it.each([null,'2035-01-02T02:00:00Z'])('唯一电脑仅在本次创建核实后授权一次，关闭前核实登记 %s',async plannedTime=>{
  prepareComputer();
  const done=vi.fn();
  render(<AnfReviewPreparation {...props} plannedTime={plannedTime} onSubmitted={done}/>);await prepare();
  await screen.findByText('工作电脑');
  expect(screen.getByText(plannedTime?/到点自动执行/:/立即自动执行/)).toBeTruthy();
  expect(writes()).toHaveLength(0);
  create();
  await waitFor(()=>expect(done).toHaveBeenCalledTimes(1));
  expect(writes()).toEqual([['/automation/my-review-starts',{method:'POST',signal:expect.any(AbortSignal),body:{
    binding_id:computer.binding_id,resource_generation:3,task_id:'fixture-task',execution_id:'fixture-execution',
    brand_id:scope.brand_id,application_id:scope.application_id}}]]);
  expect(vi.mocked(readReviewCollection).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(coreRequest).mock.invocationCallOrder[1]);
  expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
});
it('多台电脑必须选择，外链参数不能代选或批准，回执不符只能按原设备核对',async()=>{
  const other={...computer,binding_id:'d'.repeat(32),device_name:'第二台'};
  prepareComputer([computer,other]);
  window.history.replaceState({},'','/?binding_id='+computer.binding_id);
  const done=vi.fn();
  render(<AnfReviewPreparation {...props} onSubmitted={done}/>);await prepare();
  const select=await screen.findByLabelText('选择执行电脑');
  create();expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
  fireEvent.change(select,{target:{value:other.binding_id}});
  vi.mocked(coreRequest).mockResolvedValueOnce({binding_id:computer.binding_id});
  create();await screen.findByText(/自动执行登记结果待确认/);
  expect(done).not.toHaveBeenCalled();
  expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'核对自动执行登记'}));
  await waitFor(()=>expect(done).toHaveBeenCalledTimes(1));
  expect(writes().map(([,options])=>options?.body)).toEqual([expect.objectContaining({binding_id:other.binding_id}),writes()[0][1]?.body]);
  expect(submissions.startAnfSubmission).toHaveBeenCalledTimes(1);
  window.history.replaceState({},'','/');
});
it.each([{items:[]},{items:[{...computer,revoked:true}]},{items:[{...computer,redeemed:false}]},{items:[{...computer,employee_id:'someone-else'}]},{items:[{...computer,expires_at:'2000-01-02T02:00:00Z'}]}])('无本人有效电脑保留原表且不创建无人领取的任务 %j',async ({items})=>{
  prepareComputer(items);
  const done=vi.fn();render(<AnfReviewPreparation {...props} onSubmitted={done}/>);await prepare();
  await screen.findByText(/选定电脑后才能创建任务/);
  expect((screen.getByRole('button',{name:'确认原表并创建任务'}) as HTMLButtonElement).disabled).toBe(true);
  create();expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
  expect(writes()).toHaveLength(0);expect(done).not.toHaveBeenCalled();
});
it('读取历史待恢复记录即使电脑可用也不自动批准',async()=>{
  prepareComputer();
  pending={...journal(),task_id:'fixture-task'};
  render(<AnfReviewPreparation {...props}/>);
  await screen.findByText(/上次提交结果待确认/);
  vi.spyOn(api,'describeAnfFile').mockResolvedValueOnce(pending.file);
  fireEvent.change(screen.getByLabelText('Excel 原表'),{target:{files:[new File(['synthetic'],'source.xlsx')]}});
  await waitFor(()=>expect((screen.getByRole('button',{name:'核对并继续原任务'}) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(await screen.findByRole('button',{name:'核对并继续原任务'}));
  await screen.findByRole('link',{name:'打开员工机执行复查'});
  expect(writes()).toHaveLength(0);
});

it.each(['AUTO','STORE_BUSY','EXPIRED','UNAVAILABLE','AUTHORIZED',undefined])('恢复任务的授权状态为 %s 时不再提供手动执行',async start_status=>{
  prepareComputer();
  pending={...journal(),task_id:'fixture-task'};
  vi.mocked(readReviewCollection).mockResolvedValueOnce({...task(),start_status,module_id:'P4',revision:3,review_outcome:'UNKNOWN',collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'}} as never);
  render(<AnfReviewPreparation {...props}/>);
  await screen.findByText(/上次提交结果待确认/);
  vi.spyOn(api,'describeAnfFile').mockResolvedValueOnce(pending.file);
  fireEvent.change(screen.getByLabelText('Excel 原表'),{target:{files:[new File(['synthetic'],'source.xlsx')]}});
  await waitFor(()=>expect((screen.getByRole('button',{name:'核对并继续原任务'}) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(await screen.findByRole('button',{name:'核对并继续原任务'}));
  await screen.findByRole('region',{name:'复查采集详情'});
  expect(screen.queryByRole('link',{name:'打开员工机执行复查'})).toBeNull();
  expect(writes()).toHaveLength(0);
});
it('电脑离线后只核对同一任务同一台电脑，不发起新任务',async()=>{
  prepareComputer();
  const done=vi.fn();render(<AnfReviewPreparation {...props} onSubmitted={done}/>);await prepare();
  await screen.findByText('工作电脑');
  vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(409,'REVIEW_DEVICE_OFFLINE'));
  create();await screen.findByText(/执行电脑已离线/);
  expect(done).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'核对自动执行登记'}));
  await waitFor(()=>expect(done).toHaveBeenCalledTimes(1));
  expect(writes()).toHaveLength(2);
  expect(writes()[1][1]?.body).toEqual(writes()[0][1]?.body);
  expect(submissions.startAnfSubmission).toHaveBeenCalledTimes(1);
});
it('执行记录不匹配时，不能为其他任务登记',async()=>{
  prepareComputer();
  vi.mocked(readReviewCollection).mockResolvedValueOnce({...task(),task_id:'another-task'} as never);
  render(<AnfReviewPreparation {...props}/>);await prepare();
  await screen.findByText('工作电脑');create();
  await screen.findByText(/任务与执行记录尚未核实/);
  expect(writes()).toHaveLength(0);
});
it('HCO 按本次品牌、店铺和执行记录登记到点执行',async()=>{
  const hco={...scope,brand_id:'ac21743329a6a4f80f7be4438c19c5ef',shop_id:'HCO0S01'};
  const plannedTime='2035-01-02T02:00:00Z';
  prepareComputer();
  const scheduled={...task(),...hco,state:'SCHEDULED',scheduled_for:plannedTime,schedule_id:'schedule'};
  vi.mocked(submissions.resumeAnfSubmission).mockImplementationOnce(async()=>{
    pending={...pending!,scope:hco,phase:'COMPLETE',execution_id:scheduled.execution_id};
    return scheduled;
  });
  vi.mocked(readReviewCollection).mockResolvedValueOnce({...scheduled,collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'}} as never);
  const done=vi.fn();render(<AnfReviewPreparation {...props} scope={hco} plannedTime={plannedTime} onSubmitted={done}/>);await prepare();
  await screen.findByText('工作电脑');create();
  await waitFor(()=>expect(done).toHaveBeenCalledTimes(1));
  expect(writes()).toHaveLength(1);
  expect(writes()[0][1]?.body).toMatchObject({brand_id:hco.brand_id,execution_id:scheduled.execution_id,task_id:scheduled.task_id});
});

it.each([scope.employee_id,'colleague'])('已核实的授权留给本人确认，插件在冻结前仍要核对品牌与活动 %s',async target=>{
  render(<AnfReviewPreparation {...props} device="browser"/>);
  await uploadBrowserFile();
  vi.mocked(openOperations).mockResolvedValueOnce([{operation_id:crypto.randomUUID(),
    operation_type:'employee.grant.create',state:'COMMITTED',acknowledgement_state:'UNACKNOWLEDGED',
    available_acknowledgement_mode:'OBJECT_VERIFIED',result_ref:{type:'grant',id:'grant',employee_id:target}} as OperationReceipt]);
  vi.mocked(verifyActivity).mockRejectedValueOnce(new Error('活动仅适用于另一品牌，请核对编号。'));
  create();
  expect((await screen.findByRole('alert')).textContent).toContain('仅适用于另一品牌');
  expect(verifyActivity).toHaveBeenCalledOnce();
  expect(submissions.startAnfSubmission).not.toHaveBeenCalled();
  expect(submissions.resumeAnfSubmission).not.toHaveBeenCalled();
  expect(registerBrowserStart).not.toHaveBeenCalled();
});

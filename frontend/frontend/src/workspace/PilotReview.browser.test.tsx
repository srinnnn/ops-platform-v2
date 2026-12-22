import {createHash,webcrypto} from 'node:crypto';
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import PilotReview from './PilotReview';
import {reviewSettingsConfirmed} from './reviewTaskSubmission';
vi.mock('./reviewTaskSubmission',async original=>({...await original<typeof import('./reviewTaskSubmission')>(),reviewSettingsConfirmed:vi.fn()}));
import {saveExecutionName} from '../api/executionNames';

vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:()=> 'synthetic-csrf'}));
vi.mock('../api/executionNames',async original=>({...await original<typeof import('../api/executionNames')>(),saveExecutionName:vi.fn()}));
afterEach(()=>{cleanup();localStorage.clear();sessionStorage.clear();vi.unstubAllGlobals();vi.resetAllMocks();});

const brand='b3fcfcc319ba669fae2a92780cc62601',app='p4-bape-price-verification';
const props={brandId:brand,applicationId:app,employeeId:'owner'};
const device={employee_id:'owner',device_name:'工作浏览器',binding_id:'a'.repeat(32),resource_generation:4,
  client:'chrome',ready_brand_ids:[brand],resource_id:'b'.repeat(32),expires_at:'2099-02-01T00:00:00Z',
  redeemed:true,revoked:false,scheduled_reviews:true};
const digest=createHash('sha256').update('synthetic').digest('hex');
const original={brand_id:brand,application_id:app,employee_id:'owner',shop_id:'22',task_id:'f'.repeat(32),
  standard_sha256:digest,tool:'bape',operation:'price_review',export_confirmed:true};
const queued={...original,execution_id:'execution-a',state:'QUEUED'};
const starts='/api/core/v1/automation/my-review-starts';
const tasks='/api/p4/v1/bape/price-verifications';
const devices='/api/core/v1/me/device-bindings?'+new URLSearchParams({brand_id:brand,application_id:app,client:'chrome'});
const due='2099-01-01T08:00:00.000Z';
const confirmation='确认导出全部商品并开始核验';

function backend(options:{rejectMappingOnce?:boolean;devices?:(read:number)=>unknown[];approval?:'lost'|'missing'|'wrong';scheduled?:boolean;
  alter?:Record<string,unknown>;task?:Record<string,unknown>}={}){
  vi.stubGlobal('crypto',webcrypto);
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_k:unknown,_o:unknown,fn:(lock:object)=>unknown)=>fn({})}});
  const approvals:Record<string,unknown>[]=[],posts:string[]=[],creates:FormData[]=[];
  let reads=0;
  let current=options.task??{...original,state:'PREPARED',...options.alter};
  const request=vi.fn(async(path:string,opts?:RequestInit)=>{
    if(opts?.method==='POST')posts.push(path);
    if(path.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'22',label:'BAPE 智慧商城'}]});
    if(path.includes('/tasks?'))return Response.json({items:[]});
    if(path===tasks+'/inspection')return Response.json({sha256:digest,sheets:[{name:'价格',rows:[{number:1,values:['SKU','目标价']}]}]});
    if(path===devices)return Response.json({items:options.devices?.(++reads)??[device]});
    if(path===tasks){
      creates.push(opts?.body as FormData);
      if(options.rejectMappingOnce&&creates.length===1)return Response.json({detail:'BAPE_MAPPING_REJECTED_BEFORE_CREATE'},{status:422});
    }
    if(path.endsWith('/dispatch')||path.endsWith('/schedule'))current=options.scheduled?
      {...queued,scheduled_for:due,schedule_id:'plan1',state:'SCHEDULED'}:queued;
    if(path===starts){
      const body=JSON.parse(String(opts?.body));
      approvals.push(body);
      if(options.approval)throw Error('lost');
      return Response.json(body);
    }
    if(path.startsWith(starts+'/execution-a?')){
      if(options.approval==='missing')return Response.json({error:{code:'RESOURCE_NOT_FOUND'}},{status:404});
      return Response.json({...approvals[0],...(options.approval==='wrong'?{binding_id:'d'.repeat(32)}:{})});
    }
    if(path===starts+'/execution-a')return Response.json({execution_id:queued.execution_id,task_id:queued.task_id,
      start_status:approvals.length&&options.approval!=='missing'?'AUTO':'MANUAL',chrome_bape_price:true});
    return Response.json(current);
  });
  vi.stubGlobal('fetch',request);
  return {request,approvals,posts,creates};
}

async function open(plannedTime:string|null=null){
  const finished=vi.fn();
  render(<PilotReview {...props} canCreate flow={{taskName:'核验目标价',plannedTime,onSubmitted:finished}}/>);
  await screen.findByText('BAPE 智慧商城');
  const file=new File(['synthetic'],'targets.xlsx');
  Object.defineProperty(file,'arrayBuffer',{value:async()=>new TextEncoder().encode('synthetic').buffer});
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[file]}});
  await screen.findByText('确认商品编码和目标价');
  const submit=screen.getByRole('button',{name:confirmation}) as HTMLButtonElement;
  expect(screen.queryByText(/原程序|员工机|员工端/)).toBeNull();
  return {finished,submit};
}

it.each([false,true])('店 22 选表即预览，显式确认才建单并只授权原浏览器，预约 %s',async scheduled=>{
  const {request,approvals,posts,creates}=backend({scheduled});
  const {finished,submit}=await open(scheduled?due:null);
  await screen.findByText(/采集浏览器 · 工作浏览器/);
  expect(screen.getByText(/BAPE 店铺（22）导出一次全部商品及规格，仅用于核价，不修改价格/)).toBeTruthy();
  expect(posts).toEqual([tasks+'/inspection']);
  expect(screen.queryByRole('combobox',{name:'采集浏览器'})).toBeNull();
  expect(submit.disabled).toBe(false);
  fireEvent.submit(submit.form!);fireEvent.submit(submit.form!);
  await waitFor(()=>expect(finished).toHaveBeenCalledTimes(1));
  expect(creates).toHaveLength(1);
  expect(creates[0].get('export_confirmed')).toBe('true');
  expect(creates[0].get('shop_id')).toBe('22');
  expect(posts).toEqual([tasks+'/inspection',tasks,'/api/p4/v1/tasks/'+original.task_id+(scheduled?'/schedule':'/dispatch'),starts]);
  expect(approvals).toEqual([{task_id:original.task_id,brand_id:brand,application_id:app,binding_id:device.binding_id,
    resource_generation:4,execution_id:queued.execution_id,chrome_bape_price:true,...(scheduled?{scheduled_reviews:true,due_at:due}:{})}]);
  expect(saveExecutionName).toHaveBeenCalledTimes(1);
  expect(request.mock.calls.some(([path])=>path.endsWith('/me/device-bindings')||path.includes('/my-review-resources'))).toBe(false);
});

it('多浏览器必须选择，不能代选其他账号或改派',async()=>{
  const second={...device,binding_id:'c'.repeat(32),resource_id:'d'.repeat(32),device_name:'另一个浏览器'};
  const {approvals}=backend({devices:()=>[device,second]});
  const {submit,finished}=await open();
  const select=await screen.findByLabelText('采集浏览器') as HTMLSelectElement;
  expect(submit.disabled).toBe(true);
  fireEvent.change(select,{target:{value:select.options[2].value}});
  expect(submit.disabled).toBe(false);
  fireEvent.submit(submit.form!);
  await waitFor(()=>expect(finished).toHaveBeenCalledTimes(1));
  expect(approvals[0].binding_id).toBe(second.binding_id);
});

it.each(['wrong owner','wrong brand','old device','offline','no scheduled permission'])('浏览器不符合范围时不能创建 %s',async reason=>{
  const {creates}=backend({devices:()=>reason==='offline'?[]:[{...device,
    employee_id:reason==='wrong owner'?'other':'owner',ready_brand_ids:reason==='wrong brand'?['c'.repeat(32)]:[brand],
    client:reason==='old device'?undefined:'chrome',scheduled_reviews:reason==='no scheduled permission'?undefined:true}]});
  const {submit}=await open(reason==='no scheduled permission'?due:null);
  await screen.findByText(/请连接 Chrome|暂时无法核对插件|暂无授权覆盖/);
  expect(submit.disabled).toBe(true);
  expect(creates).toHaveLength(0);
});

it('确认前设备授权变化不创建，不改派',async()=>{
  const {creates}=backend({devices:n=>[{...device,resource_generation:n}]});
  const {submit}=await open();
  await screen.findByText(/采集浏览器 · 工作浏览器/);
  expect(submit.disabled).toBe(false);
  fireEvent.submit(submit.form!);
  await screen.findByText(/尚未创建任务/);
  expect(creates).toHaveLength(0);
});

it.each(['lost','missing','wrong'] as const)('登记结果未知只核实原执行和原浏览器，不重发 %s',async approval=>{
  const {request,approvals,creates}=backend({approval});
  const {finished,submit}=await open();
  await screen.findByText(/采集浏览器 · 工作浏览器/);
  expect(submit.disabled).toBe(false);
  fireEvent.submit(submit.form!);
  if(approval==='lost')await waitFor(()=>expect(finished).toHaveBeenCalledTimes(1));
  else{
    await screen.findByText(/任务已创建/);
    expect(finished).not.toHaveBeenCalled();
    expect(screen.queryByRole('link',{name:'打开员工端采集价格'})).toBeNull();
  }
  expect(request.mock.calls.some(([path])=>path===starts+'/execution-a?binding_id='+device.binding_id+'&resource_generation=4')).toBe(true);
  expect(approvals).toHaveLength(1);
  expect(creates).toHaveLength(1);
});

it.each([{export_confirmed:false},{shop_id:'23'},{standard_sha256:'9'.repeat(64)}])('创建回执不符，不派发 %o',async alter=>{
  const {posts}=backend({alter});
  const {submit}=await open();
  await screen.findByText(/采集浏览器 · 工作浏览器/);
  expect(submit.disabled).toBe(false);
  fireEvent.submit(submit.form!);
  await screen.findByText(/请先到任务记录核对/);
  expect(posts).toEqual([tasks+'/inspection',tasks]);
});

const report={...queued,state:'COMPLETED',capture_sha256:'1'.repeat(64),review_outcome:'PASS',
  result_receipt:{task_id:queued.task_id,execution_id:queued.execution_id,result_id:queued.task_id,result_sha256:'5'.repeat(64)},
  review_result:{producer:'FUNCTIONS',complete:true,outcome:'PASS',result_sha256:'5'.repeat(64),capture_sha256:'1'.repeat(64),standard_sha256:digest},
  result:{verification_result:'PASS',matched_skus:1,issues:0,different_skus:0,output_sha256:'a'.repeat(64)},
  file_archive:{state:'VERIFIED',inputs:{state:'VERIFIED',files:[{name:'standard.xlsx',file_id:'in',sha256:digest}]},
    output:{state:'VERIFIED',files:[{name:'bape-verification.zip',file_id:'out',sha256:'a'.repeat(64)}]}}};
it.each(['WAITING_FOR_USER','UNKNOWN','ARCHIVE_PENDING','COMPLETED','BAD_HASH','WRONG_TASK'])('仅在同单已核验归档后给出结论 %s',async state=>{
  const task=state==='WRONG_TASK'?{...report,result_receipt:{...report.result_receipt,task_id:'other'}}:
    state==='BAD_HASH'?{...report,result:{...report.result,output_sha256:'8'.repeat(64)}}:{...report,state};
  backend({task});
  render(<PilotReview {...props} canCreate={false} canExecute openTask={original.task_id} expectedExecution={queued.execution_id}/>);
  await screen.findByText(/任务 ffff/);
  expect(!!screen.queryByText('结果 通过')).toBe(state==='COMPLETED');
  expect(!!screen.queryByRole('button',{name:/下载 核价报告/})).toBe(state==='COMPLETED');
  if(state==='WAITING_FOR_USER')expect(screen.getByText(/原 Chrome 中登录/)).toBeTruthy();
  expect(screen.queryByText(/员工端|员工机/)).toBeNull();
});

it.each([['INVENTORY_CHANGED','导出期间商品、规格或价格发生变化'],['CAPTURE_REJECTED','导出文件未通过校验']])(
  '已导出失败签收后给出处理建议，不显示价格结论或员工机入口 %s',async(reason,copy)=>{
    backend({task:{...queued,state:'FAILED',failure_reason:'BAPE_EXPORT_REJECTED',bape_rejection_reason:reason}});
    render(<PilotReview {...props} canCreate={false} canExecute openTask={original.task_id} expectedExecution={queued.execution_id}/>);
    const status=await screen.findByText(/本次没有核价结论/);
    expect(status.textContent).toContain(copy);
    expect(screen.queryByText(/导出前停止|结果 通过|员工端|员工机|BAPE_EXPORT_REJECTED/)).toBeNull();
    expect(screen.queryByRole('button',{name:/下载 核价报告/})).toBeNull();
  });

it('仅明确未建单的选列拒绝可以保留文件并重提',async()=>{
  const {creates,posts,approvals}=backend({rejectMappingOnce:true});
  const {submit,finished}=await open();
  await screen.findByText(/采集浏览器 · 工作浏览器/);
  fireEvent.submit(submit.form!);
  await screen.findByText(/本次未创建任务/);
  expect(posts).toEqual([tasks+'/inspection',tasks]);
  expect(approvals).toHaveLength(0);
  await waitFor(()=>expect(submit.disabled).toBe(false));
  fireEvent.submit(submit.form!);
  await waitFor(()=>expect(finished).toHaveBeenCalledTimes(1));
  expect(creates).toHaveLength(2);
  expect(approvals).toHaveLength(1);
});

it.each([true,false])('预约授权中断后刷新，核实原任务设置再继续 %s',async ready=>{
  const {approvals,creates,posts}=backend({scheduled:true,approval:'missing'});
  const {submit}=await open(due);
  await screen.findByText(/采集浏览器 · 工作浏览器/);
  fireEvent.submit(submit.form!);
  await screen.findByText(/任务已创建/);
  cleanup();
  vi.mocked(reviewSettingsConfirmed).mockResolvedValue(ready);
  render(<PilotReview {...props} canCreate flow={{taskName:'核验目标价',plannedTime:due}}/>);
  fireEvent.click(await screen.findByRole('button',{name:'核对并继续原任务'}));
  await screen.findByText(ready?/任务已创建/:/原任务设置尚未确认/);
  expect(reviewSettingsConfirmed).toHaveBeenCalledTimes(1);
  expect(creates).toHaveLength(1);
  expect(posts.filter(p=>p.endsWith('/schedule'))).toHaveLength(1);
  expect(approvals).toHaveLength(ready?2:1);
  if(ready)expect(approvals[1]).toEqual(approvals[0]);
});

it('已确认导出的本店任务从专用入口核对回执，原任务不重新派发',async()=>{
  const task={...report,state:'ARCHIVE_PENDING',file_archive:{...report.file_archive,output:{state:'PENDING'}}};
  const {posts}=backend({task});
  render(<PilotReview {...props} canCreate={false} canExecute={false} canRetryArchive openTask={original.task_id} expectedExecution={queued.execution_id}/>);
  fireEvent.click(await screen.findByRole('button',{name:'重新核对文件回执'}));
  await waitFor(()=>expect(posts).toEqual(['/api/p4/v1/tasks/'+original.task_id+'/bape-archive/retry']));
});

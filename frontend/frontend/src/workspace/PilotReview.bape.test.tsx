import React from 'react';
import {webcrypto} from 'node:crypto';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import PilotReview from './PilotReview';
import {prepareReviewTask,readReviewSubmission} from './reviewTaskSubmission';

vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:()=> 'synthetic-csrf'}));
vi.mock('../api/executionNames',async original=>({...await original<typeof import('../api/executionNames')>(),saveExecutionName:vi.fn()}));
afterEach(()=>{cleanup();localStorage.clear();sessionStorage.clear();vi.unstubAllGlobals();vi.useRealTimers();vi.restoreAllMocks();});
const app='p4-bape-price-verification';
const task={task_id:'sample',state:'QUEUED',shop_id:'shop',brand_id:'test-bape',application_id:app,employee_id:'owner'};
const scope={brandId:task.brand_id,applicationId:app,employeeId:'owner',canCreate:true};

it.each([
  ['ARCHIVE_PENDING',true,'PENDING',true],['UPLOAD_PENDING',true,'PENDING',true],
  ['UNKNOWN',true,'PENDING',false],['OUTCOME_UNKNOWN',true,'PENDING',false],
  ['UPCOMING_STATE',true,'PENDING',false],['COMPLETED',false,'PENDING',false],
  ['COMPLETED',true,'VERIFIED',false],
] as const)('补交权限与采集权限分开核实 %s %s %s',async(state,permission,archive,allowed)=>{
  const writes:string[]=[];
  const row={...task,state,execution_id:'execution',file_archive:{output:{state:archive}}};
  vi.stubGlobal('fetch',vi.fn(async(path:string,options:RequestInit)=>{
    if(options.method==='POST')writes.push(path);
    return Response.json(row);
  }));
  render(<PilotReview {...scope} canCreate={false} canExecute={false} canRetryArchive={permission}
    openTask={task.task_id} expectedExecution="execution"/>);
  await screen.findByText(/^任务 sample ·/);
  const action=screen.queryByRole('button',{name:'补交未确认的文件'});
  expect(Boolean(action)).toBe(allowed);
  expect(screen.queryByRole('link',{name:'打开员工端采集价格'})).toBeNull();
  if(action){
    fireEvent.click(action);
    await waitFor(()=>expect(writes).toEqual(['/api/core/v1/bape/tasks/sample/archive/retry']));
  }else expect(writes).toHaveLength(0);
});

it('门户 101 旧表头空列记录在重新预览后沿用原提交键，正确发起并回读原任务',async()=>{
  vi.stubGlobal('crypto',webcrypto);
  vi.stubGlobal('navigator',{locks:{request:async(_:unknown,_o:unknown,fn:(lock:object)=>unknown)=>fn({})}});
  const owner={employee_id:'owner',brand_id:'b3fcfcc319ba669fae2a92780cc62601',application_id:app,shop_id:'shop'};
  const bytes=new TextEncoder().encode('synthetic').buffer;
  const sha256=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
  const flow={taskName:'合成目标价核验',plannedTime:null,onSubmitted:vi.fn()};
  const mapping=JSON.stringify({sheet:'WeChat',header_row:1,code_column:0,price_column:0,grain:'SKU'});
  await expect(prepareReviewTask(owner,{sha256,mapping},flow,async()=>{throw Error('旧版选列被拒绝');},new AbortController().signal)).rejects.toThrow('旧版选列');
  const original=readReviewSubmission(owner)!;
  const created={...task,...owner,task_id:'a'.repeat(32),operation:'price_review',standard_sha256:sha256,state:'PREPARED'};
  let current:typeof created&{execution_id?:string}=created;
  const writes:RequestInit[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options:RequestInit)=>{
    if(path.endsWith('/me/device-bindings')||path.includes('/tasks?'))return Response.json({items:[]});
    if(path.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'shop',label:'测试店铺'}]});
    if(path.endsWith('/inspection'))return Response.json({sheets:[{name:'WeChat',rows:[
      {number:1,values:['汇总','=SUM(G3:G4)']},
      {number:2,values:['PLU','Brand Code','Cat',"B’ Cat",'Type Details','SKU RRP','到手价','到手价dis%']},
      {number:3,values:['0001','','','','','799','599','75%']},
    ]}]});
    if(path.endsWith('/price-verifications')&&options.method==='POST')writes.push(options);
    if(path.endsWith('/dispatch'))current={...created,state:'QUEUED',execution_id:'original-exec'};
    return Response.json(current);
  }));
  render(<PilotReview {...scope} brandId={owner.brand_id} flow={flow}/>);
  await screen.findByText('测试店铺');
  const file=new File([bytes],'合成.xlsx');
  Object.defineProperty(file,'arrayBuffer',{value:async()=>bytes});
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[file]}});
  fireEvent.click(screen.getByRole('button',{name:'预览表头'}));
  await screen.findByText('刷新电脑列表');
  expect(writes).toHaveLength(0);
  fireEvent.submit(screen.getByRole('button',{name:'发起价格核验'}).closest('form')!);
  await waitFor(()=>expect(flow.onSubmitted).toHaveBeenCalledTimes(1));
  expect(writes).toHaveLength(1);
  expect(new Headers(writes[0].headers).get('Idempotency-Key')).toBe(original.key);
  expect(JSON.parse(String((writes[0].body as FormData).get('mapping')))).toEqual(
    {sheet:'WeChat',header_row:2,grain:'PLU',code_column:1,price_column:7});
  await screen.findByText('任务 '+created.task_id+' · 等待员工端');
});

it('表单直接提交也校验空列与冲突，服务拒绝后保留原表及选择，提示核对记录',async()=>{
  const requests:RequestInit[]=[];
  let listing=0;
  vi.stubGlobal('fetch',vi.fn(async(path:string,options:RequestInit)=>{
    if(path.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'shop',label:'测试店铺'}]});
    if(path.includes('/tasks?')){
      listing++;
      if(listing===2)return Response.json({detail:'CORE_REQUEST_REJECTED'},{status:503});
      return Response.json({items:listing===3?[task]:[]});
    }
    if(path.endsWith('/inspection'))return Response.json({sheets:[{name:'WeChat',rows:[
      {number:1,values:['汇总','=SUM(G3:G4)']},
      {number:2,values:['PLU','Brand Code','Cat',"B’ Cat",'Type Details','SKU RRP','到手价','到手价dis%','促销金额']},
      {number:3,values:['0001','','','','','799','599','75%','579']},
    ]}]});
    requests.push(options);
    return Response.json({detail:'BAPE_INVALID_FIELD_MAPPING'},{status:422});
  }));
  render(<PilotReview {...scope}/>);
  await screen.findByText('测试店铺');
  const file=new File(['synthetic'],'合成.xlsx');
  const source=screen.getByLabelText('目标价表') as HTMLInputElement;
  fireEvent.change(source,{target:{files:[file]}});
  fireEvent.click(screen.getByRole('button',{name:'预览表头'}));
  const submit=await screen.findByRole('button',{name:'发起价格核验'}) as HTMLButtonElement;
  const price=screen.getByLabelText('目标价列') as HTMLSelectElement;
  expect(price.value).toBe('7');
  for(const value of ['','1','6','8']){
    fireEvent.change(price,{target:{value}});
    expect(submit.disabled).toBe(true);
    fireEvent.submit(submit.form!);
    expect(requests).toHaveLength(0);
    expect(sessionStorage.length).toBe(0);
  }
  fireEvent.change(price,{target:{value:'7'}});
  expect(submit.disabled).toBe(false);
  fireEvent.submit(submit.form!);
  const warning=await screen.findByText(/未通过核验/);
  expect(warning.textContent).toContain('请核对表头行');
  expect(warning.textContent).not.toMatch(/重试|继续本次提交|BAPE_INVALID/);
  expect(requests).toHaveLength(1);
  expect(JSON.parse(String((requests[0].body as FormData).get('mapping')))).toEqual(
    {sheet:'WeChat',header_row:2,grain:'PLU',code_column:1,price_column:7});
  expect(source.files?.[0]).toBe(file);expect(price.value).toBe('7');
  expect(sessionStorage.length).toBe(1);
  expect(submit.disabled).toBe(true);
  expect(screen.queryByRole('button',{name:'开始新任务'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'任务记录'}));
  await screen.findByText(/提交结果待确认，请重新读取记录/);
  fireEvent.click(screen.getByRole('button',{name:'重新读取记录'}));
  await screen.findByRole('button',{name:'sample · 等待员工端'});
  expect(requests).toHaveLength(1);
  fireEvent.click(screen.getByRole('button',{name:'新建任务'}));
  expect(source.files?.[0]).toBe(file);expect(price.value).toBe('7');
  fireEvent.change(price,{target:{value:'9'}});
  expect(submit.disabled).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'核对任务记录'}));
  await waitFor(()=>expect(listing).toBe(4));
  expect(requests).toHaveLength(1);
});
it('未开放或未能核对时提示下一步，复查只读，严格确认后才能打开员工端',async()=>{
  const reads:RequestInit[]=[];
  const results=[Response.json({portable_review_available:false}),Response.json({portable_review_available:'true'}),Response.json({portable_review_available:true})];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options:RequestInit)=>{
    reads.push(options);
    if(path.includes('/my-review-resources'))return results.shift();
    return Response.json(task);
  }));
  render(<PilotReview {...scope} openTask={task.task_id}/>);
  await screen.findByText(/暂不能从网页打开员工端/);
  expect(screen.queryByRole('link',{name:'打开员工端采集价格'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'重新检查员工端'}));
  await screen.findByText(/暂时无法确认员工端/);
  expect(screen.queryByRole('link',{name:'打开员工端采集价格'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'重新检查员工端'}));
  await waitFor(()=>expect(screen.getByRole('link',{name:'打开员工端采集价格'})).toBeTruthy());
  expect(reads.every(options=>!options.method||options.method==='GET')).toBe(true);
});
it('只读详情说明权限，不提供绕过权限的复查按钮',async()=>{
  const fetcher=vi.fn(async()=>Response.json(task));
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview {...scope} canCreate={false} canExecute={false} openTask={task.task_id}/>);
  await screen.findByText(/当前账号只能查看任务/);
  expect(screen.queryByRole('button',{name:'重新检查员工端'})).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it('任务详情尚未核实设置时由父层说明，避免错误提示权限不足',async()=>{
  const fetcher=vi.fn(async()=>Response.json({...task,execution_id:'execution'}));
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview {...scope} canCreate={false} canExecute={false} openTask={task.task_id} expectedExecution="execution"/>);
  await screen.findByText(/任务 sample · 等待员工端/);
  expect(screen.queryByText(/只能查看任务|执行权限/)).toBeNull();
  expect(screen.queryByRole('button',{name:'重新检查员工端'})).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

const browserRow={...task,task_id:'a'.repeat(32),execution_id:'b'.repeat(32),brand_id:'b3fcfcc319ba669fae2a92780cc62601',
  shop_id:'22',tool:'bape',operation:'price_review',export_confirmed:true,state:'OUTCOME_UNKNOWN'};
const detail={...scope,canCreate:false,canExecute:false,brandId:browserRow.brand_id,openTask:browserRow.task_id,
  expectedExecution:browserRow.execution_id};

it.each(['UNKNOWN','OUTCOME_UNKNOWN'])('旧浏览器接口没有本人收尾条件时沿用原等待提示 %s',async state=>{
  const fetcher=vi.fn(async(_path:string,_options:RequestInit)=>Response.json({...browserRow,state}));
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview {...detail}/>);
  await waitFor(()=>expect(fetcher).toHaveBeenCalledTimes(2));
  expect(fetcher.mock.calls.map(([path,options])=>[path,options.method])).toEqual([
    ['/api/p4/v1/bape/price-verifications/'+browserRow.task_id,'GET'],
    ['/api/core/v1/automation/review-recovery/'+browserRow.execution_id+'?brand_id='+browserRow.brand_id,'GET'],
  ]);
  expect(screen.getByText(/正在核实本单回执.*勿再次导出/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});

it.each([
  [{suspended:true},{}],[{expectedExecution:undefined},{}],[{},{state:'RUNNING'}],
  [{},{capture_sha256:'e'.repeat(64)}],[{},{result_receipt:{task_id:browserRow.task_id}}],
  [{},{state:'FAILED',failure_reason:'BAPE_EXPORT_REJECTED'}],
] as const)('未核权、缺执行编号或已有导出证据时不匹配收尾条件 %j %j',async(props,change)=>{
  const fetcher=vi.fn(async()=>Response.json({...browserRow,...change}));
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview {...detail} {...props}/>);
  await screen.findByText(/^任务 aaaa/);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(document.querySelector('button[data-bape-closure]')).toBeNull();
});

it('未导出原单已失败时，不再等待归档或提供文件重试',async()=>{
  const failed={...browserRow,state:'FAILED',failure_reason:'BAPE_NO_EXPORT',
    file_archive:{state:'PENDING',output:{state:'PENDING'}}};
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json(failed)));
  render(<PilotReview {...detail} canRetryArchive/>);
  await screen.findByText(/采集在导出前停止/);
  expect(screen.queryByText(/归档 待回执/)).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it('断线重开已归档中的原单，自动读回执行和报告，签收后保留原件及异常结论，不再提交',async()=>{
  vi.useFakeTimers();
  const tick=(ms=0)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
  const post=vi.spyOn(window,'postMessage').mockImplementation(()=>{});
  const {task_id,execution_id,brand_id}=browserRow;
  const path='/api/core/v1/automation/review-recovery/'+execution_id+'?brand_id='+brand_id;
  const notify=(state:string)=>fireEvent(window,new MessageEvent('message',{source:window,origin:location.origin,
    data:{type:'OPS_BAPE_CLOSURE_RESULT_V1',task_id,execution_id,state}}));
  const challenge='c'.repeat(64),standard_sha256='d'.repeat(64),capture_sha256='e'.repeat(64);
  const result_sha256='f'.repeat(64),output_sha256='1'.repeat(64);
  const archiving={...browserRow,state:'OUTCOME_UNKNOWN',revision:10,store_held:true,closure_received:false,
    can_cancel:false,can_unlock:false,recovery_mode:'NONE',device_confirmation:{phase:'ARCHIVING',challenge},
    device_status:'QUARANTINED',device_suffix:'123456',last_heartbeat_at:null};
  const inputs={state:'VERIFIED',files:[{name:'standard.xlsx',file_id:'input',sha256:standard_sha256}]};
  const reading={...browserRow,standard_sha256,capture_sha256,state:'UNKNOWN',execution_state:'OUTCOME_UNKNOWN',
    file_archive:{state:'PENDING',inputs,output:{state:'PENDING'}}};
  const report={...reading,state:'INCOMPLETE',execution_state:'EXECUTION_COMPLETED',review_outcome:'UNKNOWN',
    result_receipt:{task_id,execution_id,result_id:task_id,result_sha256},
    review_result:{producer:'FUNCTIONS',complete:false,outcome:'UNKNOWN',result_sha256,capture_sha256,standard_sha256},
    result:{verification_result:'INCOMPLETE',matched_skus:1,different_skus:0,issues:2,output_sha256},
    file_archive:{state:'VERIFIED',inputs,output:{state:'VERIFIED',files:[{name:'report.zip',file_id:'output',sha256:output_sha256}]}}};
  let core=archiving,task:typeof reading|typeof report=reading,interrupted=false;
  const fetcher=vi.fn(async(url:string,_options:RequestInit)=>{
    if(url===path)return Response.json(core);
    if(interrupted){interrupted=false;throw new TypeError('offline');}
    return Response.json(task);
  });
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview {...detail} canRetryArchive/>);
  await tick();
  notify('ready');
  expect(screen.getByText(/等待中台签收/)).toBeTruthy();
  expect(screen.queryByRole('button',{name:/确认|重试|重新核对/})).toBeNull();
  expect(screen.getByRole('button',{name:'下载 目标价表'})).toBeTruthy();
  interrupted=true;
  await tick(4000);
  expect(screen.getByText(/正在重新读取原任务/)).toBeTruthy();
  task=report;
  await tick(4000);
  expect(screen.queryByText(/归档 已核验|结果 核验不完整|中台已签收/)).toBeNull();
  expect(screen.queryByRole('button',{name:/下载 核价报告/})).toBeNull();
  core={...core,revision:11,state:'EXECUTION_COMPLETED',recovery_mode:'AUTO',store_held:false,closure_received:true,
    device_confirmation:{phase:'ARCHIVED',challenge}};
  await tick(5000);
  expect(screen.queryByText(/中台已签收/)).toBeNull();
  notify('closed');
  await tick();
  expect(screen.getByText(/中台已签收/)).toBeTruthy();
  expect(screen.getByText('结果 核验不完整')).toBeTruthy();
  expect(screen.getByText('核验异常项').nextElementSibling?.textContent).toBe('2');
  expect(screen.queryByText(/结果 通过|待回执|重新读取原任务/)).toBeNull();
  expect(screen.getByRole('button',{name:'下载 核价报告及原始导出'})).toBeTruthy();
  expect(post.mock.calls.every(([data])=>data.type==='OPS_BAPE_CLOSURE_CHECK_V1')).toBe(true);
  const count=fetcher.mock.calls.length;
  await tick(10000);
  expect(fetcher).toHaveBeenCalledTimes(count);
  expect(fetcher.mock.calls.every(([url,opts])=>
    [path,'/api/p4/v1/bape/price-verifications/'+task_id].includes(url)&&opts.method==='GET'&&!opts.body)).toBe(true);
});

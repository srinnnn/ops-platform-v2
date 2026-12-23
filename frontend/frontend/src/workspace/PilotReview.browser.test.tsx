import {createHash,webcrypto} from 'node:crypto';
import {afterEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import PilotReview from './PilotReview';
import {inspectBapeSetup} from './BapeSetup';
import {readReviewSubmission,reviewSettingsConfirmed} from './reviewTaskSubmission';
vi.mock('./reviewTaskSubmission',async original=>({...await original<typeof import('./reviewTaskSubmission')>(),reviewSettingsConfirmed:vi.fn()}));
import {saveExecutionName} from '../api/executionNames';

vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:()=> 'synthetic-csrf'}));
vi.mock('../api/executionNames',async original=>({...await original<typeof import('../api/executionNames')>(),saveExecutionName:vi.fn()}));
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();cleanup();localStorage.clear();sessionStorage.clear();vi.unstubAllGlobals();vi.resetAllMocks();});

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

function backend(options:{deviceDenied?:boolean;rejectMappingOnce?:boolean;devices?:(read:number)=>unknown[];approval?:'lost'|'missing'|'wrong';scheduled?:boolean;
  interruptDispatch?:(mapping:Record<string,unknown>)=>Record<string,unknown>;
  ownerRead?:(n:number)=>Record<string,unknown>|undefined;
  alter?:Record<string,unknown>;task?:Record<string,unknown>}={}){
  vi.stubGlobal('crypto',webcrypto);
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_k:unknown,_o:unknown,fn:(lock:object)=>unknown)=>fn({})}});
  const approvals:Record<string,unknown>[]=[],posts:string[]=[],creates:FormData[]=[];
  let reads=0,ownerReads=0,interrupted=false;
  let current=options.task??{...original,state:'PREPARED',...options.alter};
  const request=vi.fn(async(path:string,opts?:RequestInit)=>{
    if(opts?.method==='POST')posts.push(path);
    if(path.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'22',label:'BAPE 智慧商城'}]});
    if(path.includes('/tasks?'))return Response.json({items:[]});
    if(path===tasks+'/inspection')return Response.json({sha256:digest,sheets:[{name:'价格',rows:[{number:1,values:['SKU','目标价']}]}]});
    if(path===devices&&options.deviceDenied)return Response.json({error:{code:'PERMISSION_DENIED'}},{status:403});
    if(path===devices)return Response.json({items:options.devices?.(++reads)??[device]});
    if(interrupted&&path===tasks+'/'+original.task_id&&options.ownerRead){
      const change=options.ownerRead(++ownerReads);
      if(change)return Response.json({...current,...change});
    }
    if(path===tasks){
      creates.push(opts?.body as FormData);
      if(options.rejectMappingOnce&&creates.length===1)return Response.json({detail:'BAPE_MAPPING_REJECTED_BEFORE_CREATE'},{status:422});
    }
    if(path.endsWith('/dispatch')||path.endsWith('/schedule')){
      current=options.scheduled?{...queued,scheduled_for:due,schedule_id:'plan1',state:'SCHEDULED'}:queued;
      if(options.interruptDispatch&&!interrupted){
        interrupted=true;
        const mapping=JSON.parse(String(creates[0].get('mapping')));
        current={...current,parameters:{mapping},file_archive:{inputs:report.file_archive.inputs},...options.interruptDispatch(mapping)};
        // Preserve P4's decision even when revalidation aborts the caller's fetch.
        const signal=opts!.signal!;
        return new Promise<Response>((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
      }
    }
    if(path===starts){
      const body=JSON.parse(String(opts?.body));
      approvals.push(body);
      if(options.approval)throw Error('lost');
      return Response.json(body);
    }
    if(path.startsWith(starts+'/execution-a?')){
      if(!approvals.length||options.approval==='missing')return Response.json({error:{code:'RESOURCE_NOT_FOUND'}},{status:404});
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
  const form=(suspended=false)=><PilotReview {...props} canCreate suspended={suspended}
    flow={{taskName:'核验目标价',plannedTime,onSubmitted:finished}}/>;
  const {rerender}=render(form());
  await screen.findByText('BAPE 智慧商城');
  const file=new File(['synthetic'],'targets.xlsx');
  Object.defineProperty(file,'arrayBuffer',{value:async()=>new TextEncoder().encode('synthetic').buffer});
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[file]}});
  await screen.findByText('确认商品编码和目标价');
  const submit=screen.getByRole('button',{name:confirmation}) as HTMLButtonElement;
  expect(screen.queryByText(/原程序|员工机|员工端/)).toBeNull();
  return {finished,submit,suspend:(value:boolean)=>rerender(form(value))};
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
  const next=setupReply();
  const {submit}=await open(reason==='no scheduled permission'?due:null);
  if(reason==='wrong owner'||reason==='old device')await screen.findByText(/暂时无法核对插件/);
  else{
    (await next(0))('offline');
    await screen.findByText(reason==='no scheduled permission'?/暂无授权覆盖/:/本机暂时无法接收核价任务/);
  }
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
  if(state==='WAITING_FOR_USER'){
    expect(screen.getByText(/原浏览器登录智慧商城.*自动继续/)).toBeTruthy();
    expect(screen.queryByText(/扩展选项/)).toBeNull();
  }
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

it('明确无权查看接单名单时提示核对权限，不要求重新登记',async()=>{
  const {creates}=backend({deviceDenied:true});
  const {submit}=await open();
  await screen.findByText(/当前账号无权查看 BAPE 接单浏览器/);
  expect(screen.queryByText(/登记本机接收复查任务/)).toBeNull();
  expect(submit.disabled).toBe(true);
  expect(creates).toHaveLength(0);
});

function setupReply(){
  const post=vi.spyOn(window,'postMessage');
  const requests=()=>post.mock.calls.map(([msg])=>msg).filter(m=>m.type==='OPS_BAPE_SETUP_V1');
  return async (index:number)=>{
    await waitFor(()=>expect(requests().length).toBeGreaterThan(index));
    const {requestId}=requests()[index];
    expect(requests()[index]).toEqual({type:'OPS_BAPE_SETUP_V1',requestId:expect.stringMatching(/^[a-f0-9]{32}$/)});
    return (state:string,permission=false,overrides:MessageEventInit={},block?:typeof device)=>
      fireEvent(window,new MessageEvent('message',{source:window,origin:location.origin,
        data:{type:'OPS_BAPE_SETUP_RESULT_V1',requestId,state,permission,merchantVerified:state==='ready',
          blocked:block?createHash('sha256').update([requestId,block.binding_id,block.resource_id,block.resource_generation].join(':')).digest('hex'):undefined},...overrides}));
  };
}

it('首次确认连接后自动核对同一张表，连接恢复不自动导出',async()=>{
  let eligible=false;
  const {posts,creates,approvals}=backend({devices:()=>eligible?[device]:[]});
  const next=setupReply();
  const {submit}=await open();
  const file=screen.getByLabelText('目标价表') as HTMLInputElement;
  const originalFile=file.files![0];
  const price=document.querySelector('select[name=price]') as HTMLSelectElement;
  const column=price.value;
  const reply=await next(0);
  reply('unregistered');
  expect(await screen.findByText(/首次使用，请确认允许本机连接/)).toBeTruthy();
  expect(screen.queryByText(/打开扩展选项|登记本机|商家网站授权与检查/)).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'确认连接'}));
  expect(submit.disabled).toBe(true);
  fireEvent.focus(window);
  const again=await next(1);
  reply('ready',true);
  again('permission');
  expect(await screen.findByText(/本机尚未授权访问智慧商城/)).toBeTruthy();
  expect(submit.disabled).toBe(true);
  eligible=true;
  fireEvent.focus(window);
  await screen.findByText(/采集浏览器 · 工作浏览器/);
  expect(screen.queryByText(/本机尚未授权/)).toBeNull();
  expect(file.files![0]).toBe(originalFile);
  expect(document.querySelector('select[name=price]')).toBe(price);
  expect(column).toBeTruthy();
  expect(price.value).toBe(column);
  expect(submit.disabled).toBe(false);
  expect(posts).toEqual([tasks+'/inspection']);
  expect(creates).toHaveLength(0);
  expect(approvals).toHaveLength(0);
});

it('插件建议不能替代本人接单名单，忽略异源、旧请求和未知状态',async()=>{
  const {creates}=backend({devices:()=>[]});
  const next=setupReply();
  const {submit}=await open();
  const reply=await next(0);
  reply('permission',false,{origin:'https://other.invalid'});
  reply('permission',false,{source:null});
  reply('permission',false,{data:{type:'OPS_BAPE_SETUP_RESULT_V1',requestId:'0'.repeat(32),state:'permission'}});
  reply('constructor');
  reply('ready',true);
  expect(await screen.findByText(/中台尚未确认/)).toBeTruthy();
  expect(submit.disabled).toBe(true);
  expect(creates).toHaveLength(0);
});

it.each(['0.2.5','0.2.6','0.2.7'])('已有 %s 提示无法自动核对店铺，不误报未装或要求手动登记',async version=>{
  backend({devices:()=>[]});
  const next=setupReply();
  const {submit}=await open();
  const reply=await next(0);
  const [ping]=vi.mocked(window.postMessage).mock.calls.find(([m])=>m.type==='OPS_ANF_PING_V2')!;
  reply('',false,{data:{type:'OPS_ANF_READY_V2',requestId:ping.requestId,version}});
  expect(await screen.findByText(/当前版本无法自动核对店铺/)).toBeTruthy();
  expect(screen.queryByRole('button',{name:'打开扩展选项'})).toBeNull();
  expect(screen.getByRole('link',{name:/插件安装说明/}).getAttribute('href')).toBe('/downloads');
  expect(submit.disabled).toBe(true);
});

it('重新聚焦时原浏览器已离线，不擅自换成另一台',async()=>{
  const second={...device,binding_id:'c'.repeat(32),resource_id:'d'.repeat(32),device_name:'另一个浏览器'};
  const {creates}=backend({devices:n=>n===1?[device]:[second]});
  const {submit}=await open();
  await screen.findByText(/采集浏览器 · 工作浏览器/);
  fireEvent.focus(window);
  const select=await screen.findByLabelText('采集浏览器') as HTMLSelectElement;
  expect(select.value).toBe('');
  expect(submit.disabled).toBe(true);
  expect(creates).toHaveLength(0);
});

it('旧活动插件须先更新，不引导无效登记',async()=>{
  backend({devices:()=>[]});
  const next=setupReply();
  const {submit}=await open();
  const reply=await next(0);
  const [ping]=vi.mocked(window.postMessage).mock.calls.find(([m])=>m.type==='OPS_ANF_PING_V2')!;
  reply('',false,{data:{type:'OPS_ANF_READY_V2',requestId:ping.requestId,version:'0.2.4'}});
  await screen.findByText(/当前插件不支持 BAPE 核价/);
  expect(screen.queryByText(/登记本机接收复查任务/)).toBeNull();
  expect(submit.disabled).toBe(true);
});

it.each([['missing','可留在后台'],['login','请登录 BAPE'],['wrongShop','当前商城店铺不符'],['ambiguous','检测到多个商城账号']])(
  '本机连接正常但商家为 %s 时不建单，身份恢复后无需重选原表',async(state,hint)=>{
    const {creates}=backend();
    const next=setupReply();
    const {submit}=await open();
    (await next(0))(state,true,{},device);
    await screen.findByText(new RegExp(hint));
    expect(submit.disabled).toBe(true);
    expect(screen.queryByRole('button',{name:'确认连接'})).toBeNull();
    fireEvent.focus(window);
    (await next(1))('ready',true);
    await screen.findByText(/采集浏览器 · 工作浏览器/);
    expect(submit.disabled).toBe(false);
    expect(creates).toHaveLength(0);
  });

it('刚撤销权限时，即使中台暂未移除本机，提交前也会阻止创建',async()=>{
  const {creates}=backend();
  const next=setupReply();
  const {submit}=await open();
  (await next(0))('ready',true);
  await screen.findByText(/采集浏览器 · 工作浏览器/);
  fireEvent.submit(submit.form!);
  (await next(1))('permission',false,{},device);
  (await next(2))('permission',false,{},device);
  await screen.findByText(/本机尚未授权访问智慧商城/);
  expect(submit.disabled).toBe(true);
  expect(creates).toHaveLength(0);
});

it('缺少本机权限时其他已核对的浏览器仍可用',async()=>{
  const other={...device,binding_id:'c'.repeat(32),resource_id:'d'.repeat(32),device_name:'另一台'};
  backend({devices:()=>[device,other]});
  const next=setupReply();
  const {submit}=await open();
  (await next(0))('permission',false,{},device);
  await screen.findByText(/采集浏览器 · 另一台/);
  expect(submit.disabled).toBe(false);
});

it('插件超时只提示未收到回应，切换账号或关闭表单后不采纳迟到回应',async()=>{
  vi.stubGlobal('crypto',webcrypto);
  vi.useFakeTimers();
  const controller=new AbortController();
  const setup=inspectBapeSetup(controller.signal,false);
  await vi.advanceTimersByTimeAsync(4500);
  expect(await setup).toEqual({state:'silent'});
  const pending=inspectBapeSetup(controller.signal,false);
  controller.abort();
  await expect(pending).rejects.toMatchObject({name:'AbortError'});
});

it('暂时复核操作资格后，不能将先前选中的浏览器改派到剩下的一台',async()=>{
  const other={...device,binding_id:'c'.repeat(32),resource_id:'d'.repeat(32),device_name:'另一台'};
  let initial=true;
  const {creates}=backend({devices:()=>initial?[device,other]:[other]});
  const {submit,suspend}=await open();
  const selection=await screen.findByLabelText('采集浏览器') as HTMLSelectElement;
  fireEvent.change(selection,{target:{value:selection.options[1].value}});
  expect(submit.disabled).toBe(false);
  initial=false;
  suspend(true);
  suspend(false);
  await screen.findByText(/另一台/);
  expect(submit.disabled).toBe(true);
  expect((screen.getByLabelText('采集浏览器') as HTMLSelectElement).value).toBe('');
  expect(creates).toHaveLength(0);
});

const submissionScope={employee_id:'owner',brand_id:brand,application_id:app,shop_id:'22'};
async function interruptAfterSubmit(reason=''){
  const scheduled=reason==='预约';
  const inputs=report.file_archive.inputs,source=inputs.files[0];
  let browser=device;
  const {request,posts,creates,approvals}=backend({scheduled,devices:()=>[browser],ownerRead:n=>{
    if(reason==='排队前'&&n===1)return {state:'UNKNOWN',execution_id:undefined};
    if((reason==='尚未留号'&&n===1)||(reason==='无执行号且允许人工重试'&&n>1))
      return {state:'PREPARED',execution_id:undefined,execution_rejection:{outcome:'NOT_APPLIED',code:'NOT_SUBMITTED'}};
    if(reason==='复核时已领取'&&n>1)return {state:'RUNNING'};
    if(reason==='复核时执行号变化'&&n>1)return {execution_id:'another-execution'};
    return undefined;
  },interruptDispatch:mapping=>{
    switch(reason){
      case '已领取':return {state:'RUNNING'};
      case '已开始导出':return {bape_export_started:true};
      case '原表变化':return {standard_sha256:'9'.repeat(64)};
      case '归档未核验':return {file_archive:{inputs:{...inputs,state:'PENDING'}}};
      case '多份原件':return {file_archive:{inputs:{...inputs,files:[source,{...source,file_id:'extra'}]}}};
      case '归档原件变化':return {file_archive:{inputs:{...inputs,files:[{...source,sha256:'8'.repeat(64)}]}}};
      case '映射变化':return {parameters:{mapping:{...mapping,price_column:3}}};
      default:return {};
    }
  }});
  const {submit,suspend,finished}=await open(scheduled?due:null);
  await screen.findByText(/采集浏览器 · 工作浏览器/);
  fireEvent.submit(submit.form!);
  const path='/api/p4/v1/tasks/'+original.task_id+(scheduled?'/schedule':'/dispatch');
  const writes=[tasks+'/inspection',tasks,path];
  await waitFor(()=>expect(posts).toEqual(writes));
  const index=request.mock.calls.findIndex(([url])=>url===path);
  const pending=readReviewSubmission(submissionScope);
  expect(pending).toMatchObject({task_id:original.task_id,attempted:true,name:{display_name:'核验目标价'}});
  expect(pending?.execution_id).toBeUndefined();
  suspend(true);
  await act(async()=>{await expect(request.mock.results[index].value).rejects.toMatchObject({name:'AbortError'});});
  expect(saveExecutionName).not.toHaveBeenCalled();
  expect(approvals).toHaveLength(0);
  if(reason==='浏览器资源变化')browser={...device,resource_id:'c'.repeat(32)};
  suspend(false);
  return {request,posts,writes,creates,approvals,pending,finished};
}

it('即时核价派发回执被资格重验打断，自动核对同单、沿用原名称且只授权原浏览器一次',async()=>{
  const {request,posts,writes,creates,approvals,pending,finished}=await interruptAfterSubmit();
  await waitFor(()=>expect(finished).toHaveBeenCalledTimes(1),{timeout:2500});
  expect(request.mock.calls.some(([url,opts])=>url===tasks+'/'+original.task_id&&opts?.method==='GET')).toBe(true);
  expect(creates).toHaveLength(1);
  expect(posts).toEqual([...writes,starts]);
  expect(saveExecutionName).toHaveBeenCalledTimes(1);
  expect(vi.mocked(saveExecutionName).mock.calls[0].slice(0,3)).toEqual(['owner',queued.execution_id,pending!.name]);
  expect(approvals).toEqual([{task_id:original.task_id,brand_id:brand,application_id:app,binding_id:device.binding_id,
    resource_generation:device.resource_generation,execution_id:queued.execution_id,chrome_bape_price:true}]);
  expect(readReviewSubmission(submissionScope,original.task_id)).toEqual({...pending,execution_id:queued.execution_id});
});

it.each(['排队前','尚未留号'])('派发仍在途中时只读等待，排队后继续原设置 · %s',async reason=>{
  const {posts,writes,finished,approvals}=await interruptAfterSubmit(reason);
  await screen.findByText(/正在核对 BAPE 店铺 22 的原任务/);
  expect(posts).toEqual(writes);
  await waitFor(()=>expect(finished).toHaveBeenCalledTimes(1),{timeout:7500});
  expect(posts).toEqual([...writes,starts]);
  expect(approvals).toHaveLength(1);
  expect(saveExecutionName).toHaveBeenCalledTimes(1);
},9000);

it.each(['无执行号且允许人工重试','已领取','复核时已领取','复核时执行号变化','已开始导出','原表变化','归档未核验','多份原件','归档原件变化','浏览器资源变化','映射变化','预约'])(
  '派发回执中断后保留原任务，不自动写入或重新派发 · %s',async reason=>{
    const {posts,writes,creates,approvals,pending,finished}=await interruptAfterSubmit(reason);
    await waitFor(()=>expect(screen.getByRole('button',{name:'核对并继续原任务'}).matches(':disabled')).toBe(false));
    expect(creates).toHaveLength(1);
    expect(posts).toEqual(writes);
    expect(saveExecutionName).not.toHaveBeenCalled();
    expect(approvals).toHaveLength(0);
    expect(finished).not.toHaveBeenCalled();
    expect(readReviewSubmission(submissionScope)).toEqual(pending);
  });

it('核对接单资格时锁住本人已确认的浏览器',async()=>{
  const other={...device,binding_id:'c'.repeat(32),resource_id:'d'.repeat(32),device_name:'另一台'};
  const {approvals}=backend({devices:()=>[device,other]});
  const next=setupReply();
  const {submit,finished}=await open();
  (await next(0))('ready',true);
  const selection=await screen.findByLabelText('采集浏览器') as HTMLSelectElement;
  fireEvent.change(selection,{target:{value:selection.options[2].value}});
  fireEvent.submit(submit.form!);
  const checked=await next(1);
  expect(selection.disabled).toBe(true);
  checked('ready',true);
  await waitFor(()=>expect(finished).toHaveBeenCalledTimes(1),{timeout:2500});
  expect(approvals.map(row=>row.binding_id)).toEqual([other.binding_id]);
});

it('刷新后出现第二台时要求本人选择，下一次复查仍保留手选结果',async()=>{
  const other={...device,binding_id:'c'.repeat(32),resource_id:'d'.repeat(32),device_name:'另一台'};
  backend({devices:n=>n===1?[device]:[device,other]});
  const next=setupReply();
  const {submit}=await open();
  (await next(0))('ready',true);
  await screen.findByText(/采集浏览器 · 工作浏览器/);
  fireEvent.focus(window);
  (await next(1))('ready',true);
  const select=await screen.findByLabelText('采集浏览器') as HTMLSelectElement;
  expect(select.value).toBe('');
  expect(submit.disabled).toBe(true);
  const chosen=select.options[2].value;
  fireEvent.change(select,{target:{value:chosen}});
  fireEvent.focus(window);
  (await next(2))('ready',true);
  expect((await screen.findByLabelText('采集浏览器') as HTMLSelectElement).value).toBe(chosen);
  expect(submit.disabled).toBe(false);
});

it('建单后本机失去商城权限，明确说明恢复办法，确认后只交原单一次',async()=>{
  const {creates,approvals,posts}=backend();
  const next=setupReply();
  const {submit,finished}=await open();
  (await next(0))('ready',true);
  await screen.findByText(/采集浏览器 · 工作浏览器/);
  fireEvent.submit(submit.form!);
  (await next(1))('ready',true);
  (await next(2))('permission',false,{},device);
  await screen.findByText(/任务已创建.*允许插件访问.*核对并继续原任务/);
  expect(creates).toHaveLength(1);
  expect(approvals).toHaveLength(0);
  expect(finished).not.toHaveBeenCalled();
  // The original task and manual approval status are read back after the notice appears.
  fireEvent.click(await screen.findByRole('button',{name:'核对并继续原任务'}));
  (await next(3))('ready',true);
  await waitFor(()=>expect(finished).toHaveBeenCalledTimes(1));
  expect(creates).toHaveLength(1);
  expect(posts.filter(path=>path.endsWith('/dispatch'))).toHaveLength(1);
  expect(approvals.map(row=>row.binding_id)).toEqual([device.binding_id]);
});

it.each(['SCHEDULED','QUEUED'])('预约时间已过且未获授权时不再引导补授权 %s',async state=>{
  backend({scheduled:true,approval:'missing'});
  const {submit}=await open(due);
  await screen.findByText(/采集浏览器 · 工作浏览器/);
  fireEvent.submit(submit.form!);
  await screen.findByRole('button',{name:'核对并继续原任务'});
  cleanup();
  vi.spyOn(Date,'now').mockReturnValue(Date.parse(due)+1000);
  const {posts}=backend({task:{...queued,state,schedule_id:'plan1',scheduled_for:due}});
  render(<PilotReview {...props} canCreate flow={{taskName:'核验目标价',plannedTime:due}}/>);
  await screen.findByText(/预约时间已过.*不能补授权/);
  expect(screen.queryByRole('button',{name:'核对并继续原任务'})).toBeNull();
  expect(posts).toHaveLength(0);
});

it('已错过授权的预约单仍保留目标价表下载失败提示',async()=>{
  const {posts}=backend({task:{...queued,schedule_id:'plan1',scheduled_for:'2020-01-01T08:00:00Z',
    file_archive:{inputs:report.file_archive.inputs}}});
  render(<PilotReview {...props} canCreate={false} canExecute openTask={original.task_id} expectedExecution={queued.execution_id}/>);
  await screen.findByText(/预约时间已过.*不能补授权/);
  fireEvent.click(screen.getByRole('button',{name:'下载 目标价表'}));
  await waitFor(()=>{
    expect(screen.getByText(/预约时间已过.*不能补授权/)).toBeTruthy();
    expect(screen.getByText('文件授权回执无效。')).toBeTruthy();
  });
  expect(posts).toEqual(['/api/p4/v1/tasks/'+original.task_id+'/files/in/access-authorizations']);
});

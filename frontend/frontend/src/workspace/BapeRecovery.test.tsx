import {act,cleanup,fireEvent,render,screen} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import BapeRecovery from './BapeRecovery';
import EmployeeTaskDetail from './EmployeeTaskDetail';
import PilotReview from './PilotReview';

vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'owner',revision:1,is_superadmin:true}})}));
afterEach(()=>{cleanup();history.replaceState(null,'','/');vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllGlobals();});

const ids={task_id:'a'.repeat(32),execution_id:'b'.repeat(32)};
const scope={...ids,brand_id:'b3fcfcc319ba669fae2a92780cc62601',application_id:'p4-bape-price-verification',shop_id:'22'};
const path='/api/core/v1/automation/review-recovery/'+ids.execution_id+'?brand_id='+scope.brand_id;
const challenge='c'.repeat(64);
const before={...scope,state:'OUTCOME_UNKNOWN',revision:42,store_held:true,closure_received:false,can_cancel:false,
  can_unlock:false,recovery_mode:'NONE',device_confirmation:{phase:'REQUIRED',challenge},
  device_status:'OFFLINE',device_suffix:'123456',last_heartbeat_at:null};
const after={...before,state:'FAILED',revision:43,store_held:false,closure_received:true,recovery_mode:'MANUAL',
  device_confirmation:{phase:'RECEIVED',challenge}};
const consent={...before,device_confirmation:{phase:'ARCHIVE_REQUIRED',challenge}};
const snapshotConsent={...before,device_confirmation:{phase:'SNAPSHOT_REQUIRED',challenge}};
const archiving={...consent,device_confirmation:{phase:'ARCHIVING',challenge}};
const archived={...after,state:'EXECUTION_COMPLETED',recovery_mode:'AUTO',device_confirmation:{phase:'ARCHIVED',challenge}};
const button=()=>document.querySelector('button[data-bape-closure]:enabled');
const panel=(state='UNKNOWN')=><BapeRecovery task={{...scope,state}}>等待原单回执</BapeRecovery>;
function message(state:string,data:Record<string,unknown>={},origin=location.origin,source:Window|null=window){
  fireEvent(window,new MessageEvent('message',{source,origin,data:{type:'OPS_BAPE_CLOSURE_RESULT_V1',...ids,state,...data}}));
}
function prepare(){
  vi.useFakeTimers();
  const post=vi.spyOn(window,'postMessage').mockImplementation(()=>{});
  const model:{row:unknown;state:string;identity?:()=>Promise<Response>;report?:object;readStatus?:number}={row:before,state:'UNKNOWN'};
  const fetcher=vi.fn(async(url:string,_options:RequestInit)=>{
    if(url===path)return Response.json(model.row);
    if(url==='/api/core/v1/me'&&model.identity)return model.identity();
    if(url.endsWith('/notifications/history'))return Response.json({items:[]});
    if(url.endsWith('/display-name'))return Response.json({}, {status:403});
    if(url.endsWith('/'+ids.task_id)&&model.readStatus)return new Response(null,{status:model.readStatus});
    if(url.endsWith('/'+ids.task_id))return Response.json({...scope,employee_id:'owner',tool:'bape',operation:'price_review',
      standard_sha256:'f'.repeat(64),export_confirmed:true,state:model.state,...model.report});
    throw Error('非预期请求');
  });
  vi.stubGlobal('fetch',fetcher);
  return {post,model,fetcher};
}
const tick=(ms=0)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});

const actor={status:'ACTIVE',is_superadmin:true,employee_id:'owner'};
const original={...scope,employee_id:actor.employee_id,state:'OUTCOME_UNKNOWN',export_confirmed:true};

const snapshot={export_id:'321',exported_at:'2030-01-03T18:20:40Z',observed_at:'2030-01-04T13:44:36+08:00',
  on_sale_delta:4,sku_delta:-9,changed_items_verified:false,catalog_products:112,catalog_skus:345};
const report={state:'INCOMPLETE',execution_state:'EXECUTION_COMPLETED',capture_sha256:'1'.repeat(64),review_outcome:'UNKNOWN',
  result_receipt:{...ids,result_id:ids.task_id,result_sha256:'5'.repeat(64)},
  review_result:{producer:'FUNCTIONS',complete:false,outcome:'UNKNOWN',result_sha256:'5'.repeat(64),capture_sha256:'1'.repeat(64),standard_sha256:'f'.repeat(64)},
  result:{verification_result:'INCOMPLETE',matched_skus:3,issues:1,different_skus:2,output_sha256:'a'.repeat(64),export_snapshot:snapshot},
  file_archive:{state:'VERIFIED',inputs:{state:'VERIFIED',files:[{name:'standard.xlsx',file_id:'in',sha256:'f'.repeat(64)}]},
    output:{state:'VERIFIED',files:[{name:'verification.zip',file_id:'out',sha256:'a'.repeat(64)}]}}};
const detail=<PilotReview brandId={scope.brand_id} applicationId={scope.application_id} employeeId="owner" canCreate={false}
  openTask={ids.task_id} expectedExecution={ids.execution_id}/>;

it('重开详情先到的报告须等本人原机和同单签收，按北京时间分开显示原件核价及后续变化',async()=>{
  const {model,fetcher}=prepare();
  model.report=report;
  model.row={...archived,task_id:'other'};
  render(detail);
  await tick();
  message('closed');
  expect(screen.getByText(/正在核对原单签收回执和核价报告/)).toBeTruthy();
  model.row=archived;
  await tick(5000);
  expect(screen.queryByText(/原始导出文件|原件核价结果|价格一致|净增|通过/)).toBeNull();
  expect(screen.queryByRole('button',{name:/下载 核价报告/})).toBeNull();
  message('closed',{execution_id:'other'});
  await tick();
  expect(screen.queryByText(/原件核价结果/)).toBeNull();
  message('closed');
  await tick();
  expect(screen.getByText(/北京时间 2030\/1\/4 02:20:40.*编号 321.*112 件商品、345 个规格/)).toBeTruthy();
  expect(screen.getByText(/北京时间 2030\/1\/4 13:44:36.*在售商品净增 4 件，规格净减 9 个.*具体变动未核实，当前全店价格尚未确认/)).toBeTruthy();
  expect(screen.getByText('原件核价结果 核验不完整')).toBeTruthy();
  expect(screen.queryByText(/通过/)).toBeNull();
  expect(screen.getByRole('button',{name:/下载 核价报告/})).toBeTruthy();
  expect(fetcher.mock.calls.every(([,options])=>options.method==='GET'&&!options.body)).toBe(true);
});

it('缺失原浏览器导出确认时，不把快照结果当成员工机报告显示',async()=>{
  const {model,post}=prepare();
  model.report={...report,export_confirmed:undefined};
  model.row=archived;
  render(detail);
  await tick();
  expect(screen.getByText(/原文件与本单的导出确认不符/)).toBeTruthy();
  expect(screen.queryByText(/价格一致|原件核价结果|通过/)).toBeNull();
  expect(screen.queryByRole('button',{name:/下载/})).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

it('原件价格一致也不显示当下全店通过，支持净减少及总数不变',async()=>{
  const {model}=prepare();
  model.report={...report,state:'COMPLETED',review_outcome:'PASS',review_result:{...report.review_result,complete:true,outcome:'PASS'},
    result:{...report.result,verification_result:'PASS',issues:0,different_skus:0,export_snapshot:{...snapshot,on_sale_delta:-3,sku_delta:0}}};
  model.row=archived;
  render(detail);
  await tick();
  message('closed');
  await tick();
  expect(screen.getByText(/在售商品净减 3 件，规格总数不变.*当前全店价格尚未确认/)).toBeTruthy();
  expect(screen.getByText(/原件核价结果 已核对的价格一致/)).toBeTruthy();
  expect(screen.queryByText(/通过/)).toBeNull();
});

it.each([
  {result_receipt:{...report.result_receipt,execution_id:'other'}},{execution_state:'OUTCOME_UNKNOWN'},
  {result:{...report.result,output_sha256:'d'.repeat(64)}},{result:{...report.result,export_snapshot:null}},
  ...[{export_id:''},{observed_at:snapshot.exported_at},{exported_at:'2030-01-04T02:20:40'},{sku_delta:0.5},
    {on_sale_delta:'4'},{catalog_products:0},{catalog_skus:null},{changed_items_verified:true}]
    .map(change=>({result:{...report.result,export_snapshot:{...snapshot,...change}}})),
])('快照、报告或签收证据不符时不展示历史结果 %j',async change=>{
  const {model}=prepare();
  model.report={...report,...change};
  model.row=archived;
  render(detail);
  await tick();
  message('closed');
  await tick();
  expect(screen.getByText(/报告与归档回执尚未核实/)).toBeTruthy();
  expect(screen.queryByText(/原始导出文件|原件核价结果|价格一致|净增|通过/)).toBeNull();
  expect(screen.queryByRole('button',{name:/下载 核价报告/})).toBeNull();
});

it('原单已确认后，报告缺导出时点时继续只读核对，补齐证据后自动显示',async()=>{
  const {model,fetcher}=prepare();
  model.row=snapshotConsent;
  render(detail);
  await tick();
  message('ready');
  expect(button()).toBeTruthy();
  model.row=archived;
  model.report={...report,result:{...report.result,export_snapshot:undefined}};
  await tick(5000);
  message('closed');
  await tick();
  expect(screen.queryByText(/原单已归档|价格一致|原件核价结果/)).toBeNull();
  model.report=report;
  await tick(4000);
  expect(screen.getByText(/原件核价结果 核验不完整/)).toBeTruthy();
  expect(screen.getByText(/原单已归档，中台已签收/)).toBeTruthy();
  expect(fetcher.mock.calls.every(([,options])=>options.method==='GET'&&!options.body)).toBe(true);
});

it.each([502,503,504])('读原单遇到 %i 后只读续查签收和报告',async status=>{
  const {model,fetcher}=prepare();
  model.row=snapshotConsent;
  render(detail);
  await tick();
  message('ready');
  expect(button()).toBeTruthy();
  model.row=archived;
  model.readStatus=status;
  await tick(5000);
  message('closed');
  await tick();
  expect(screen.queryByText(/原单已归档|价格一致|原件核价结果/)).toBeNull();
  model.readStatus=undefined;
  model.report=report;
  await tick(4000);
  expect(screen.getByText(/原件核价结果 核验不完整/)).toBeTruthy();
  expect(screen.getByText(/原单已归档，中台已签收/)).toBeTruthy();
  expect(fetcher.mock.calls.every(([,options])=>options.method==='GET'&&!options.body)).toBe(true);
});

async function reconnect(row:unknown=snapshotConsent){
  history.replaceState(null,'','/workspace/workbench-p4?brand_id='+scope.brand_id);
  const {model,fetcher,post}=prepare();
  const sent=vi.spyOn(window,'dispatchEvent');
  const owners=()=>sent.mock.calls.filter(([event])=>event.type==='portal-auth-confirmed')
    .map(([event])=>(event as CustomEvent).detail);
  const checks=()=>post.mock.calls.filter(([data])=>data.type==='OPS_BAPE_CLOSURE_CHECK_V1');
  model.row=row;
  model.identity=async()=>Response.json(actor);
  const view=render(<BapeRecovery task={original}>等待</BapeRecovery>);
  await tick();
  const setup=(state='expired')=>{
    const requestId=post.mock.calls.find(([data])=>data.type==='OPS_BAPE_SETUP_V1')?.[0].requestId;
    expect(requestId).toMatch(/^[a-f0-9]{32}$/);
    fireEvent(window,new MessageEvent('message',{origin:location.origin,source:window,
      data:{type:'OPS_BAPE_SETUP_RESULT_V1',state,requestId}}));
  };
  return {view,model,fetcher,post,owners,checks,setup};
}

it.each([consent,snapshotConsent])('重登后仅在原单收到不可用且本机同人登记过期时核实身份，仍由插件独立决定是否可确认 %j',async row=>{
  const {fetcher,owners,checks,setup}=await reconnect(row);
  message('unavailable',{execution_id:'other'});
  expect(checks()).toHaveLength(1);
  message('unavailable');
  message('unavailable');
  setup();
  await tick();
  expect(owners()).toEqual([{employee_id:'owner'}]);
  expect(checks()).toEqual(Array(2).fill([{type:'OPS_BAPE_CLOSURE_CHECK_V1',...ids},location.origin]));
  expect(button()).toBeNull();
  message('unavailable');
  await tick(5000);
  message('unavailable');
  await tick();
  expect(owners()).toHaveLength(1);
  expect(checks()).toHaveLength(3);
  expect(fetcher.mock.calls.map(([url])=>url)).toEqual([path,'/api/core/v1/me',path]);
  expect(fetcher.mock.calls.every(([,options])=>options.method==='GET'&&options.cache==='no-store'&&!options.body)).toBe(true);
  message('ready');
  expect(button()).toBeTruthy();
});

it.each(['switched','unknown','unregistered','ready'])('本机登记状态 %s 禁止更换插件账号',async state=>{
  const {setup,owners,checks,fetcher}=await reconnect();
  message('unavailable');
  setup(state);
  await tick();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(owners()).toEqual([]);
  expect(checks()).toHaveLength(1);
});

it.each([before,archiving,archived])('旧收尾、已确认或已签收阶段不追加身份通知 %j',async row=>{
  const {post,owners}=await reconnect(row);
  message('unavailable');
  await tick();
  expect(post).toHaveBeenCalledTimes(1);
  expect(owners()).toEqual([]);
});

it.each([{...actor,status:'INACTIVE'},{...actor,is_superadmin:false},{...actor,employee_id:'another'},null])(
  '登录失效或身份不符时不通知、不补发检查 %j',async me=>{
    const {setup,owners,checks,model}=await reconnect();
    model.identity=async()=>Response.json(me,{status:me?200:401});
    message('unavailable');
    setup();
    await tick();
    expect(owners()).toEqual([]);
    expect(checks()).toHaveLength(1);
    expect(button()).toBeNull();
  });

it.each(['portal-auth-expired','portal-auth-confirmed','pagehide','popstate','ready','unmount','next'])(
  '核实中遇到 %s 时丢弃迟到的本人回应',async interruption=>{
    const {view,setup,owners,checks,model}=await reconnect();
    let resolve!:(response:Response)=>void;
    model.identity=()=>new Promise<Response>(done=>{resolve=done;});
    message('unavailable');
    setup();
    await tick();
    expect(resolve).toBeDefined();
    if(interruption==='unmount')view.unmount();
    else if(interruption==='ready')message('ready');
    else if(interruption==='next')await tick(5000);
    else fireEvent(window,new CustomEvent(interruption,{detail:{employee_id:'other'}}));
    const prior=checks().length;
    resolve(Response.json(actor));
    await tick();
    expect(owners()).not.toContainEqual({employee_id:'owner'});
    expect(checks()).toHaveLength(prior);
  });

it('原工作台详情只用一个重新核实入口，等待原机确认，读回同单失败和收尾回执后才提示释放',async()=>{
  const {post,fetcher,model}=prepare();
  const app={application_id:scope.application_id,name:'价格核验',actions:['view','execute','file.upload'],active:true,module_id:'P4',revision:1};
  render(<EmployeeTaskDetail row={{...scope,state:'OUTCOME_UNKNOWN',created_at:'2026-12-23'}} apps={[app]} brands={[]}/>);
  await tick();
  const reload=screen.getByRole('button',{name:'重新核实原任务'});
  expect(post.mock.calls).toEqual([[{type:'OPS_BAPE_CLOSURE_CHECK_V1',...ids},location.origin]]);
  expect(button()).toBeNull();
  message('ready');
  const confirm=screen.getByRole('button',{name:'确认结束旧任务并释放店铺'});
  expect(button()).toBe(confirm);
  expect(confirm.dataset).toMatchObject({taskId:ids.task_id,executionId:ids.execution_id});
  expect(screen.getByText(/未导出商品.*失败留档.*不可撤销/)).toBeTruthy();
  expect(screen.queryByText(/核实本单回执|强制解锁|取消任务|核对并继续原任务/)).toBeNull();
  expect(document.body.innerHTML).not.toContain(challenge);
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(post).toHaveBeenCalledTimes(1);
  message('pending');
  await tick();
  expect(button()).toBeNull();
  message('unavailable');
  expect(screen.getByText(/收尾结果待确认/)).toBeTruthy();
  message('ready');
  expect(button()).toBeNull();
  model.row=after;
  fireEvent.click(reload);
  await tick();
  message('ready');
  expect(button()).toBeNull();
  expect(screen.queryByText(/店铺 22 已释放/)).toBeNull();
  const reads=()=>fetcher.mock.calls.filter(([url])=>url===path).length;
  const previous=reads();
  message('closed');
  await tick();
  expect(reads()).toBeGreaterThan(previous);
  expect(screen.queryByText(/店铺 22 已释放/)).toBeNull();
  model.state='FAILED';
  await tick(5000);
  expect(screen.getByText(/店铺 22 已释放.*失败留档.*未生成核价结论/)).toBeTruthy();
  expect(screen.queryByRole('button',{name:/结束旧任务|重新核实原任务/})).toBeNull();
  expect(fetcher.mock.calls.every(([,options])=>options.method==='GET'&&!options.body)).toBe(true);
  expect(post.mock.calls.every(([data])=>Object.keys(data).sort().join(',')==='execution_id,task_id,type')).toBe(true);
});

it('只接收同窗同源同单结果，消息不能代替服务端回执',async()=>{
  const {model}=prepare();
  render(panel());
  await tick();
  message('ready',{},'https://other.test');
  message('ready',{},location.origin,null);
  message('ready',{task_id:'other'});
  message('ready',{execution_id:'other'});
  message('ready',{type:'OPS_BAPE_SETUP_RESULT_V1'});
  expect(button()).toBeNull();
  await tick(4500);
  expect(screen.getByText(/暂时无法核实原浏览器/)).toBeTruthy();
  await tick(500);
  message('ready');
  expect(button()).toBeTruthy();
  message('closed');
  await tick();
  model.row={...after,revision:before.revision};
  await tick(5000);
  message('ready');
  expect(button()).toBeNull();
  expect(screen.queryByText(/店铺 22 已释放/)).toBeNull();
});

it('丢回执后重新打开已失败原单，只读核对原机与收尾回执',async()=>{
  const {model,fetcher}=prepare();
  model.row=after;
  render(panel('FAILED'));
  await tick();
  expect(screen.getByText(/正在核对原浏览器和旧任务的收尾回执/)).toBeTruthy();
  message('ready');
  expect(button()).toBeNull();
  expect(screen.queryByText(/店铺 22 已释放/)).toBeNull();
  message('closed');
  await tick();
  expect(screen.getByText(/店铺 22 已释放/)).toBeTruthy();
  await tick(15000);
  expect(fetcher.mock.calls.map(([url,options])=>[url,options.method])).toEqual([[path,'GET'],[path,'GET']]);
});

it('确认未被受理且旧证明已过期才允许重新点击，已开始后不回退',async()=>{
  const {model}=prepare();
  model.row=consent;
  render(panel());
  await tick();
  message('pending');
  await tick();
  message('ready');
  expect(button()).toBeNull();
  message('reconfirm');
  await tick();
  expect(screen.getByRole('button',{name:'确认继续核验并归档'})).toBeTruthy();
  model.row=archiving;
  await tick(5000);
  message('reconfirm');
  message('unconfirmed');
  expect(button()).toBeNull();
  expect(screen.getByText(/已停止采集并保留原单/)).toBeTruthy();
});

it('按导出时点核价只沿用一次原单确认，原授权与执行版本不能互换，归档后才显示签收',async()=>{
  const {model,post,fetcher}=prepare();
  model.row=snapshotConsent;
  const onArchive=vi.fn();
  render(<BapeRecovery task={original} reportReady onArchive={onArchive}>等待原单回执</BapeRecovery>);
  await tick();
  expect(button()).toBeNull();
  message('ready');
  const approve=screen.getByRole('button',{name:'确认继续核验并归档'});
  expect(approve.dataset).toMatchObject({bapeArchive:'',bapeClosure:'',taskId:ids.task_id,executionId:ids.execution_id});
  expect(screen.getByText(/按原导出时点.*全部商品和规格.*后续变化会写入报告.*不影响原件核价.*不会新建任务、再次导出或修改价格/)).toBeTruthy();
  expect(document.body.innerHTML).not.toContain(challenge);
  expect(screen.getAllByRole('button')).toHaveLength(1);
  message('pending');
  await tick();
  expect(button()).toBeNull();
  message('reconfirm');
  await tick();
  expect(button()).toBeTruthy();
  for(const row of [consent,{...snapshotConsent,revision:43},{...archiving,revision:43}]){
    model.row=row;
    await tick(5000);
    message('ready');
    expect(button()).toBeNull();
  }
  model.row=archiving;
  await tick(5000);
  message('reconfirm');
  expect(button()).toBeNull();
  expect(screen.getByText(/已收到确认.*等待中台签收/)).toBeTruthy();
  message('closed');
  await tick();
  expect(screen.queryByText(/原单已归档/)).toBeNull();
  model.row=archived;
  await tick(5000);
  message('closed');
  await tick();
  expect(screen.getByText(/原单已归档，中台已签收/)).toBeTruthy();
  expect(onArchive.mock.calls).toEqual([false,true].map(verified=>[{execution_id:ids.execution_id,snapshot:true,verified}]));
  expect(fetcher.mock.calls.every(([url,options])=>url===path&&options.method==='GET'&&!options.body)).toBe(true);
  expect(post.mock.calls.every(([data])=>data.type==='OPS_BAPE_CLOSURE_CHECK_V1')).toBe(true);
});

it('已导出原单仅原浏览器可确认，页面仅查状态，处理中不再确认且不接受旧阶段或过早的关闭消息',async()=>{
  const {model,post,fetcher}=prepare();
  model.row=consent;
  const view=render(panel());
  await tick();
  expect(button()).toBeNull();
  message('ready');
  const confirm=screen.getByRole('button',{name:'确认继续核验并归档'});
  expect(confirm.dataset).toMatchObject({bapeArchive:'',bapeClosure:'',taskId:ids.task_id,executionId:ids.execution_id});
  expect(screen.getByText(/原授权已到期.*全部商品和规格.*不会新建任务、再次导出或修改价格/)).toBeTruthy();
  expect(document.body.innerHTML).not.toContain(challenge);
  fireEvent.click(confirm);
  expect(post.mock.calls).toEqual([[{type:'OPS_BAPE_CLOSURE_CHECK_V1',...ids},location.origin]]);
  model.row=archiving;
  message('pending');
  await tick();
  expect(screen.getByText(/已收到确认.*等待中台签收/)).toBeTruthy();
  message('ready');
  expect(button()).toBeNull();
  message('closed');
  model.row=consent;
  await tick(5000);
  message('ready');
  expect(button()).toBeNull();
  for(const revision of [before.revision,before.revision+2]){
    model.row={...archived,revision};
    await tick(5000);
    expect(screen.queryByText(/原单已归档|正在核对原单签收回执/)).toBeNull();
  }
  model.row=archived;
  await tick(5000);
  expect(screen.getByText(/正在核对原单签收回执/)).toBeTruthy();
  message('closed');
  await tick();
  expect(screen.queryByText(/原单已归档/)).toBeNull();
  view.rerender(<BapeRecovery task={{...scope,state:'INCOMPLETE'}} reportReady readOnly>等待原单回执</BapeRecovery>);
  await tick();
  expect(screen.getByText(/原单已归档，中台已签收/)).toBeTruthy();
  expect(screen.queryByText(/失败留档|未导出|通过/)).toBeNull();
  const count=fetcher.mock.calls.length;
  await tick(15000);
  expect(fetcher).toHaveBeenCalledTimes(count);
  expect(fetcher.mock.calls.every(([url,options])=>url===path&&options.method==='GET'&&!options.body)).toBe(true);
  expect(post.mock.calls.every(([data])=>Object.keys(data).sort().join(',')==='execution_id,task_id,type')).toBe(true);
});

it.each([archiving,archived])('中断后重开已确认原单只核实归档，不再授权或结束旧单 %j',async row=>{
  const {model,post}=prepare();
  model.row=row;
  render(panel());
  await tick();
  message('ready');
  expect(button()).toBeNull();
  expect(post).toHaveBeenCalledTimes(1);
  await tick(5000);
  expect(post).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/旧任务|原单已归档/)).toBeNull();
});

it.each([
  {...snapshotConsent,store_held:false},{...snapshotConsent,closure_received:true},{...snapshotConsent,can_cancel:true},
  {...snapshotConsent,task_id:'other'},{...snapshotConsent,shop_id:'23'},{...snapshotConsent,state:'FAILED'},
  {...consent,store_held:false},{...consent,closure_received:true},{...consent,can_unlock:true},
  {...archiving,recovery_mode:'AUTO'},{...archiving,state:'RUNNING'},{...archiving,shop_id:'23'},
  {...archived,revision:0},{...archived,state:'FAILED'},{...archived,recovery_mode:'MANUAL'},
  {...archived,store_held:true},{...archived,closure_received:false},
])('归档状态和原单证据不符时不显示操作及签收 %j',async row=>{
  const {model,post}=prepare();
  model.row=row;
  render(panel());
  await tick();
  message('ready');
  message('closed');
  expect(post).not.toHaveBeenCalled();
  expect(button()).toBeNull();
  expect(screen.getByText('等待原单回执')).toBeTruthy();
});

it.each([
  {device_confirmation:undefined},{device_confirmation:{phase:'REQUIRED',challenge:'bad'}},
  {task_id:'other'},{execution_id:'other'},{shop_id:'23'},{brand_id:'other'},{application_id:'other'},
  {store_held:false},{can_cancel:true},{can_unlock:true},{state:'RUNNING'},{closure_received:true},{revision:0},
  {device_suffix:''},{device_status:'REVOKED'},{last_heartbeat_at:'bad'},
  {...after,recovery_mode:'AUTO'},{...after,store_held:true},{...after,closure_received:false},
])('旧接口、对象不符或回执不完整时保留原提示且不询问插件 %j',async change=>{
  const {model,post}=prepare();
  model.row={...before,...change};
  render(panel());
  await tick();
  message('ready');
  expect(post).not.toHaveBeenCalled();
  expect(button()).toBeNull();
  expect(screen.getByText('等待原单回执')).toBeTruthy();
});

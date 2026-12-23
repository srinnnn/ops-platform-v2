import {act,cleanup,fireEvent,render,screen} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import BapeRecovery from './BapeRecovery';
import EmployeeTaskDetail from './EmployeeTaskDetail';

vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'owner',revision:1,is_superadmin:true}})}));
afterEach(()=>{cleanup();vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllGlobals();});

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
  const model:{row:unknown;state:string}={row:before,state:'UNKNOWN'};
  const fetcher=vi.fn(async(url:string,_options:RequestInit)=>{
    if(url===path)return Response.json(model.row);
    if(url.endsWith('/notifications/history'))return Response.json({items:[]});
    if(url.endsWith('/display-name'))return Response.json({}, {status:403});
    if(url.endsWith('/'+ids.task_id))return Response.json({...scope,employee_id:'owner',tool:'bape',operation:'price_review',
      standard_sha256:'f'.repeat(64),export_confirmed:true,state:model.state});
    throw Error('非预期请求');
  });
  vi.stubGlobal('fetch',fetcher);
  return {post,model,fetcher};
}
const tick=(ms=0)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});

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

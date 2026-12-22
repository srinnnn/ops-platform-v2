import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import ReviewCollections from './ThreeBrandReviewCollections';
import {coreRequest} from '../api/core';
vi.mock('../api/core',()=>({coreRequest:vi.fn()}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
const scope={brand:'fixture-brand',from:'2026-12-09',to:'2026-12-10'};
const row={task_id:'a'.repeat(32),brand_id:scope.brand,application_id:'p4-bape-price-verification',employee_id:'fixture-employee',state:'COMPLETED',operation:'price_review',shop_id:'fixture-shop',outcome:'FAIL',binding_state:'BOUND',collection:{state:'COMPLETE'},timing:{executionMs:12,deliveryMs:null}};
const summary={source_state:'AVAILABLE',total:25,outcomes:{PASS:20,FAIL:1,UNKNOWN:4},exception_count:1};
it('分页读取不缩小总量，未知耗时留空，详情沿同一品牌范围读取',async()=>{
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?summary:path.includes('/'+row.task_id+'?')?row:{source_state:'AVAILABLE',items:[row],next_cursor:path.includes('cursor=')?null:'page-two'});
  render(<ReviewCollections scope={scope}/>);
  expect(await screen.findByText('25')).toBeTruthy();
  expect(screen.getByText('12 毫秒')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('自动释放 未知');
  fireEvent.click(screen.getByRole('button',{name:'下一页'}));
  await waitFor(()=>expect(screen.queryByRole('button',{name:'下一页'})).toBeNull());
  expect(screen.getByText('25')).toBeTruthy();
  expect(vi.mocked(coreRequest).mock.calls.filter(([path])=>path.includes('/summary?')).every(([path])=>!path.includes('cursor='))).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:/查看任务/}));
  expect(await screen.findByRole('region',{name:'复查任务详情'})).toBeTruthy();
});
it('管理中心按所选原任务执行编号核实店铺，展开前不读取占用',async()=>{
  const failure={...row,state:'FAILED',execution_id:'original-execution'};
  const query='/automation/review-recovery/original-execution?brand_id='+row.brand_id;
  vi.mocked(coreRequest).mockImplementation(async path=>path===query?{...failure,revision:1,store_held:true,device_status:'OFFLINE',device_suffix:'232323',closure_received:false,last_heartbeat_at:null,can_unlock:false,can_cancel:false,recovery_mode:'NONE'}:
    path.includes('/summary?')?summary:path.includes('/'+row.task_id+'?')?failure:{source_state:'AVAILABLE',items:[failure],next_cursor:null});
  render(<ReviewCollections scope={scope}/>);
  fireEvent.click(await screen.findByRole('button',{name:/查看任务/}));
  const button=await screen.findByText('核实店铺和电脑状态');
  expect(vi.mocked(coreRequest).mock.calls.some(([path])=>path===query)).toBe(false);
  fireEvent.click(button);
  await screen.findByText(/本任务占用中/);
  expect(screen.queryByText('强制解锁')).toBeNull();
});
it('已确认解锁后刷新原页统计，刷新中和刷新后均保留原详情已核实的结果',async()=>{
  let released=false;
  const original={...row,state:'FAILED',execution_id:'old-execution'};
  const held={device_suffix:'ab1234',store_held:true,recovery_mode:'NONE',state:'OUTCOME_UNKNOWN'};
  const done={...held,store_held:false,recovery_mode:'MANUAL',state:'FAILED',recovery_seconds:10};
  const page=(recovery:typeof held)=>({source_state:'AVAILABLE',items:[{...original,recovery}],next_cursor:null});
  let finish!:(data:unknown)=>void;
  vi.mocked(coreRequest).mockImplementation(async (path,options)=>{
    if(path.includes('/summary?'))return summary;
    if(path.includes('/'+original.task_id+'?'))return original;
    if(path.includes('/automation/review-recovery/')){
      if(options?.method==='POST'){released=true;return {};}
      return {...original,...(released?done:held),revision:released?2:1,device_status:released?'READY':'BUSY',
        closure_received:released,last_heartbeat_at:null,can_unlock:!released,can_cancel:false};
    }
    if(!path.includes('cursor=page-two'))return {...page(held),next_cursor:'page-two'};
    return released?new Promise(resolve=>{finish=resolve;}):page(held);
  });
  render(<ReviewCollections scope={scope}/>);
  fireEvent.click(await screen.findByRole('button',{name:'下一页'}));
  await screen.findByText('返回首页');
  fireEvent.change(screen.getByLabelText('电脑尾号'),{target:{value:'1234'}});
  fireEvent.click(screen.getByRole('button',{name:/查看任务/}));
  fireEvent.click(await screen.findByText('核实店铺和电脑状态'));
  fireEvent.click(await screen.findByText('强制解锁'));
  fireEvent.click(screen.getByText('确认强制解锁'));
  await screen.findByText('人工处理');
  expect(screen.queryByText(/待核实 1/)).toBeNull();
  await waitFor(()=>expect(finish).toBeTypeOf('function'));
  await act(async()=>finish(page(done)));
  expect(screen.getByText('人工处理')).toBeTruthy();
  expect(screen.getByText(/本任务未占用/)).toBeTruthy();
  expect(screen.getByText(/人工解锁 1/)).toBeTruthy();
  expect((screen.getByLabelText('电脑尾号') as HTMLInputElement).value).toBe('1234');
  expect(vi.mocked(coreRequest).mock.calls.filter(([path])=>path.includes('cursor=page-two'))).toHaveLength(2);
});
it('当前页筛选和统计复用列表，缺失时长不补零，正常执行占用不计入待核实',async()=>{
  const items=[
    {device_suffix:'012345',store_held:false,recovery_mode:'AUTO',recovery_seconds:0},
    {device_suffix:'123456',store_held:false,recovery_mode:'MANUAL',recovery_seconds:8},
    {device_suffix:'abc999',store_held:true,recovery_mode:'NONE',state:'OUTCOME_UNKNOWN'},
    {device_suffix:'',store_held:true,recovery_mode:'NONE',state:'RUNNING'},
    {device_suffix:'',store_held:false,recovery_mode:'AUTO'},
    undefined,
  ].map((recovery,i)=>({...row,task_id:'task-'+i,shop_id:i===1?'other-shop':'22',recovery}));
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?summary:{source_state:'AVAILABLE',items,next_cursor:'page-two'});
  render(<ReviewCollections scope={scope}/>);
  await screen.findByText('task-2');
  const status=screen.getByRole('status');
  expect(status.textContent).toContain('显示 6 / 6 条');
  expect(status.textContent).toContain('自动释放 2，人工解锁 1，待核实 1');
  expect(status.textContent).toContain('1 条缺少占用记录');
  expect(status.textContent).toContain('平均用时 4 秒');
  expect(screen.getByText('0 秒')).toBeTruthy();
  const set=(label:string,value:string)=>fireEvent.change(screen.getByLabelText(label),{target:{value}});
  set('店铺编号','22');set('任务编号','task-');set('占用状态','held');set('电脑尾号','999');
  expect(screen.getByText('task-2')).toBeTruthy();
  expect(status.textContent).toContain('显示 1 / 6 条');
  expect(screen.getByText('25')).toBeTruthy();
  set('任务编号','no-match');
  expect(screen.getByText('当前页没有符合筛选条件的任务。')).toBeTruthy();
  fireEvent.click(screen.getByText('清空本页筛选'));
  set('占用状态','unknown');
  expect(screen.getByText('task-5')).toBeTruthy();
  expect(status.textContent).toContain('自动释放 未知');
  expect(vi.mocked(coreRequest)).toHaveBeenCalledTimes(2);
});

it.each([['e4df136a99874a164cf5910e8f8921c9','ANF0S01'],['ac21743329a6a4f80f7be4438c19c5ef','HCO0S01']])('AF/HCO 使用原采集契约，仅读取本页及选中详情 %s',async(brand,shop)=>{
  const item={...row,brand_id:brand,application_id:'p4-anf-hco-review',module_id:'P4',execution_id:'current-id',shop_id:shop,outcome:undefined,
    review_outcome:'UNKNOWN',recovery:{state:'FAILED',device_suffix:'fe0123',store_held:true,recovery_mode:'NONE'}};
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/'+item.task_id+'?')?item:{source:'core_service_task_workspaces',items:[item],next_cursor:null});
  render(<ReviewCollections scope={{...scope,brand}}/>);
  await screen.findByText(shop);
  expect(screen.getByRole('status').textContent).toContain('待核实 1');
  expect(screen.queryByText('任务总量')).toBeNull();
  expect(coreRequest).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button',{name:/查看任务/}));
  await screen.findByText('核实店铺和电脑状态');
  expect(coreRequest).toHaveBeenCalledTimes(2);
  expect(vi.mocked(coreRequest).mock.calls.every(([path])=>path.includes('application_id='+item.application_id)&&!path.includes('/summary'))).toBe(true);
  expect(vi.mocked(coreRequest).mock.calls[1][0]).toBe('/admin/review-collections/'+item.task_id+'?brand_id='+brand+'&application_id='+item.application_id);
});
it('人工取消排队任务不计为人工解锁',async()=>{
  const cancelled={...row,recovery:{state:'CANCELLED',device_suffix:'',store_held:false,recovery_mode:'MANUAL'}};
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?summary:{source_state:'AVAILABLE',items:[cancelled],next_cursor:null});
  render(<ReviewCollections scope={scope}/>);
  await screen.findByText('人工取消');
  expect(screen.getByRole('status').textContent).toContain('人工解锁 0');
  expect(screen.getByRole('status').textContent).toContain('人工取消 1');
});
it('隐藏不符合脱敏格式的设备标识',async()=>{
  const invalid={...row,recovery:{device_suffix:'private-device-id',store_held:true,recovery_mode:'NONE'}};
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?summary:{source_state:'AVAILABLE',items:[invalid],next_cursor:null});
  render(<ReviewCollections scope={scope}/>);
  await screen.findByRole('alert');
  expect(screen.queryByText('private-device-id')).toBeNull();
});

it('跨品牌记录拒绝展示，读取失败不伪装无数据',async()=>{
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?summary:{source_state:'AVAILABLE',items:[{...row,brand_id:'other'}],next_cursor:null});
  render(<ReviewCollections scope={scope}/>);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('fixture-shop')).toBeNull();
  expect(screen.queryByText('当前范围没有复查任务。')).toBeNull();
});
it('全部品牌不发起缺少范围的读取',()=>{
  render(<ReviewCollections scope={{...scope,brand:''}}/>);
  expect(screen.getByText('请先选择一个品牌查看复查任务。')).toBeTruthy();
  expect(coreRequest).not.toHaveBeenCalled();
});
it('Rituals 的不完整结论、待核对、采集与归档分别统计，详情使用同一应用',async()=>{
  const brand='6fda585d42e1e842fcdc26a34888c3be';
  const application='rituals-price-audit';
  const task={...row,brand_id:brand,application_id:application,operation:'price',state:'INCOMPLETE',outcome:'INCOMPLETE',file_archive:{state:'VERIFIED'}};
  const stats={...summary,total:28,outcomes:{...summary.outcomes,INCOMPLETE:3},collection_complete:24,result_count:24,archive_verified:23};
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?stats:path.includes('/'+task.task_id+'?')?task:{source_state:'AVAILABLE',items:[task],next_cursor:null});
  render(<ReviewCollections scope={{...scope,brand}}/>);
  expect((screen.getByLabelText('复查应用') as HTMLSelectElement).value).toBe(application);
  expect(await screen.findByText('28')).toBeTruthy();
  expect(screen.getByText('核验不完整').nextElementSibling?.textContent).toBe('3');
  expect(screen.getByText('待核对').nextElementSibling?.textContent).toBe('4');
  expect(screen.getByText('采集完整').nextElementSibling?.textContent).toBe('24');
  expect(screen.getByText('归档已核实').nextElementSibling?.textContent).toBe('23');
  fireEvent.click(screen.getByRole('button',{name:/查看任务/}));
  expect((await screen.findByRole('region',{name:'复查任务详情'})).textContent).toContain('归档：已核实');
  expect(vi.mocked(coreRequest).mock.calls.every(([path])=>path.includes('application_id='+application)&&path.includes('brand_id='+brand))).toBe(true);
});
it('Rituals 缺少不完整计数时不把它当作零',async()=>{
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?summary:{source_state:'NO_DATA',items:[],next_cursor:null});
  render(<ReviewCollections scope={{...scope,application:'rituals-price-audit'}}/>);
  expect(await screen.findByRole('alert')).toBeTruthy();
});

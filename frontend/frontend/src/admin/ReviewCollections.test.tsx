import {act,cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import ReviewCollections from './ReviewCollections';
import BusinessOperations from './BusinessOperations';
import {ApiError,coreRequest} from '../api/core';
vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
const user=vi.hoisted(()=>({employee_id:'fixture-admin',is_superadmin:true,status:'ACTIVE'}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user,status:'authenticated'})}));
afterEach(()=>{cleanup();vi.resetAllMocks();vi.useRealTimers();user.is_superadmin=true;user.status='ACTIVE';});
const scope={brand:'b3fcfcc319ba669fae2a92780cc62601',from:'2026-12-09',to:'2026-12-10'};
const basis={source:'CORE_REVIEW_TASK_PROJECTION',date_basis:'task_created',source_state:'AVAILABLE'};
const row={task_id:'a'.repeat(32),brand_id:scope.brand,application_id:'p4-bape-price-verification',employee_id:'fixture-employee',
  source_state:'AVAILABLE',created_at:'2026-12-08T16:00:00Z',state:'COMPLETED',operation:'price_review',shop_id:'fixture-shop',
  outcome:'FAIL',binding_state:'BOUND',collection:{state:'COMPLETE',recordCount:1,fileCount:null},file_archive:null,timing:{executionMs:12,deliveryMs:null}};
const summary={...basis,total:25,outcomes:{PASS:20,FAIL:1,UNKNOWN:4},exception_count:1,technical_failure_count:0,business_difference_count:1,
  result_count:21,collection_complete:23,collection_unknown:2,collection_incomplete:0,archive_verified:20,archive_unknown:3,archive_pending:2};
it('分页读取不缩小总量，未知耗时留空，详情沿同一品牌范围读取',async()=>{
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?summary:path.includes('/'+row.task_id+'?')?row:{...basis,items:[row],next_cursor:path.includes('cursor=')?null:'page-two'});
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
it.each(['PENDING','NOT_COLLECTED'])('未采集和待归档独立显示 %s',async state=>{
  const pending={...row,state:'QUEUED',outcome:'UNKNOWN',collection:{state,recordCount:null,fileCount:null},file_archive:{state:'PENDING'}};
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?summary:path.includes('/'+row.task_id+'?')?pending:{...basis,items:[pending],next_cursor:null});
  render(<ReviewCollections scope={scope}/>);
  expect(await screen.findByText(/等待采集/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:/查看任务/}));
  const detail=within(await screen.findByRole('region',{name:'复查任务详情'}));
  expect(detail.getByText(/等待采集/)).toBeTruthy();
  expect(detail.getByText('等待归档')).toBeTruthy();
});
it('跨品牌记录拒绝展示，读取失败不伪装无数据',async()=>{
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?summary:{...basis,items:[{...row,brand_id:'other'}],next_cursor:null});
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

const api=vi.mocked(coreRequest);
const af='e4df136a99874a164cf5910e8f8921c9',hco='ac21743329a6a4f80f7be4438c19c5ef';
const afApp='p4-anf-hco-review';
const afRow=(brand=af)=>({
  employee_id:'operator-1',brand_id:brand,task_id:'af-test',execution_id:'af-exec',revision:1,module_id:'P4',
  application_id:afApp,shop_id:'test-shop',state:'FAILED',review_outcome:'UNKNOWN',task_created_at:row.created_at,
  collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'},
});
const noRecords={...basis,items:[],next_cursor:null};
it('插件执行已结束但业务待核实，不将任务状态判为采集不完整',async()=>{
  const record={...afRow(),state:'INCOMPLETE',execution_device:'browser'};
  api.mockImplementation(async path=>path.includes('/summary?')?summary:{...noRecords,items:[record]});
  render(<ReviewCollections scope={{...scope,brand:af}}/>);
  expect(await screen.findByText('执行结束，结论待核实')).toBeTruthy();
  expect(screen.queryByText('采集不完整')).toBeNull();
});
const empty={...basis,total:0,result_count:0,outcomes:{PASS:0,FAIL:0,UNKNOWN:0},technical_failure_count:0,business_difference_count:0,
  exception_count:0,collection_complete:0,collection_incomplete:0,collection_unknown:0,archive_verified:0,archive_unknown:0,archive_pending:0};
const click=(name:RegExp|string)=>fireEvent.click(screen.getByRole('button',{name}));
const options=(path:string)=>new URLSearchParams(path.split('?')[1]);
const trace={coverage:'CONFIRMED_ONLINE_LINKS_ONLY',operation_receipts:{source_state:'NOT_CONNECTED',items:[],truncated:false},
  audit_events:{source_state:'UNAVAILABLE',items:[],truncated:false}};

it('管理中心业务运行抽屉沿选定品牌查到复查详情，未接调度时仅只读',async()=>{
  const proto=HTMLDialogElement.prototype;
  const methods=['showModal','close'].map(key=>[key,Object.getOwnPropertyDescriptor(proto,key)] as const);
  Object.defineProperties(proto,{
    showModal:{configurable:true,value(this:HTMLDialogElement){this.setAttribute('open','');}},
    close:{configurable:true,value(this:HTMLDialogElement){this.removeAttribute('open');}},
  });
  try{
    api.mockImplementation(async p=>{
      if(!p.startsWith('/admin/review-collections'))throw new ApiError(503,'DEPENDENCY_UNAVAILABLE');
      if(p.includes('/summary?'))return summary;
      return p.includes('af-test?')?{...basis,...afRow(),trace}:{...noRecords,items:[afRow()]};
    });
    render(<BusinessOperations scope={{...scope,brand:af}} scopeLabel="AF" summary={{rows:[],error:'',total:0}}/>);
    click('查看P4 复查派发明细');
    const drawer=within(screen.getByRole('dialog',{name:'P4 复查派发明细'}));
    fireEvent.click(await drawer.findByRole('button',{name:/查看任务/}));
    await drawer.findByRole('region',{name:'复查采集详情'});
    expect(drawer.getByText('af-exec')).toBeTruthy();
    expect(api.mock.calls.every(([,opts])=>!opts?.method||opts.method==='GET')).toBe(true);
  }finally{
    cleanup();
    for(const [key,descriptor] of methods){
      if(descriptor)Object.defineProperty(proto,key,descriptor);else Reflect.deleteProperty(proto,key);
    }
  }
});

it.each([[af,'AF'],[hco,'HCO']])('%s 列表、全量统计、分页、详情和单笔入口均使用当前品牌的实际契约',async(brand,name)=>{
  api.mockImplementation(async path=>path.includes('/summary?')?summary:path.includes('/af-test?')?{...basis,...afRow(brand),trace}:
    {...basis,items:[afRow(brand)],next_cursor:path.includes('cursor=')?null:'second'});
  render(<ReviewCollections scope={{...scope,brand}} checkExecution={task=><span>核对 {task.execution_id}</span>}/>);
  await screen.findByRole('heading',{name:name+' 活动复查'});
  await screen.findByText('25');
  fireEvent.click(await screen.findByRole('button',{name:'下一页'}));
  await screen.findByRole('button',{name:'返回首页'});
  expect(screen.getByText('25')).toBeTruthy();
  click(/查看任务/);
  expect(await screen.findByText('核对 af-exec')).toBeTruthy();
  expect(screen.getByText('关联审计暂时无法核实。')).toBeTruthy();
  const paths=api.mock.calls.map(([p])=>p);
  expect(paths.filter(p=>p.includes('/summary?'))).toHaveLength(1);
  for(const p of paths){
    const query=options(p);
    expect([query.get('brand_id'),query.get('application_id'),query.get('date_basis')]).toEqual([brand,afApp,'task_created']);
    if(p.includes('/af-test?'))expect(query.has('from')).toBe(false);
    else expect(query.get('from')).toBe(scope.from);
  }
});

it.each([['842552234f8c9496f6c55ba2359ae221','p4-rapido-review'],['44fb5b8cf9f4700a8ca57bd06605377e','p4-columbia-review']])('品牌 %s 自动带入精确应用，详情与统计不混用活动复查',async(brand,application)=>{
  const item={...row,brand_id:brand,application_id:application};
  api.mockImplementation(async path=>path.includes('/summary?')?summary:path.includes(row.task_id)?{...item,trace}:{...noRecords,items:[item]});
  render(<ReviewCollections scope={{...scope,brand}}/>);
  fireEvent.click(await screen.findByRole('button',{name:/查看任务/}));
  await screen.findByText('关联回执与审计');
  expect(api.mock.calls.every(([p])=>options(p).get('application_id')===application)).toBe(true);
  expect(api.mock.calls.at(-1)?.[0]).not.toContain('from=');
});

it.each(['technical_failure','business_difference','true'])('异常筛选 %s、员工和状态与全量汇总同范围',async exception=>{
  api.mockImplementation(async p=>p.includes('/summary?')?empty:noRecords);
  render(<ReviewCollections scope={{...scope,brand:hco}}/>);
  await screen.findByText('当前范围没有复查任务。');
  fireEvent.change(screen.getByLabelText('员工编号'),{target:{value:'operator-1'}});
  fireEvent.change(screen.getByLabelText('任务状态'),{target:{value:'FAILED'}});
  fireEvent.change(screen.getByLabelText('异常类型'),{target:{value:exception}});
  click('筛选');
  await screen.findByText('当前范围没有复查任务。');
  expect(api).toHaveBeenCalledTimes(4);
  for(const [path] of api.mock.calls.slice(2)){
    const q=options(path);
    expect([q.get('employee_id'),q.get('state'),q.get('exception')]).toEqual(['operator-1','FAILED',exception]);
    expect(q.has('limit')).toBe(!path.includes('/summary?'));
  }
});

it('来源缺失、部分覆盖、已确认空集合不混用',async()=>{
  let state='NOT_CONNECTED';
  api.mockImplementation(async p=>({...p.includes('/summary?')?empty:noRecords,source_state:state}));
  render(<ReviewCollections scope={scope}/>);
  await screen.findByText('复查统计尚未接入。');
  expect(screen.queryByText('0')).toBeNull();
  expect(screen.queryByText('当前范围没有复查任务。')).toBeNull();
  state='PARTIAL';click('刷新复查任务');
  await screen.findByText(/统计仅覆盖/);
  expect(screen.getByText('已覆盖任务')).toBeTruthy();
  expect(screen.queryByText('当前范围没有复查任务。')).toBeNull();
  state='AVAILABLE';click('刷新复查任务');
  await screen.findByText('当前范围没有复查任务。');
  expect(screen.getByText('任务总量').parentElement?.textContent).toBe('任务总量0');
});

it('统计失败不影响列表，重读统计不重用游标，撤权时收起全部数据',async()=>{
  let failed=true;
  api.mockImplementation(async p=>{
    if(p.includes('/summary?')){if(failed)throw new ApiError(503,'DEPENDENCY_UNAVAILABLE');return summary;}
    if(p.includes(row.task_id))throw new ApiError(403,'PERMISSION_DENIED');
    return {...noRecords,items:[row]};
  });
  render(<ReviewCollections scope={scope}/>);
  await screen.findByText('重读统计');
  expect(screen.getByText('fixture-shop')).toBeTruthy();
  failed=false;click('重读统计');await screen.findByText('25');
  expect(api.mock.calls.filter(([p])=>!p.includes('/summary?'))).toHaveLength(1);
  click(/查看任务/);await screen.findByText(/无权查看此范围/);
  expect(screen.queryByText('25')).toBeNull();expect(screen.queryByText('fixture-shop')).toBeNull();
});

it('未启用、普通员工、未登记或错配应用均不查数据',()=>{
  const view=render(<ReviewCollections scope={{...scope,application:afApp}}/>);
  view.rerender(<ReviewCollections scope={{...scope,brand:'unregistered'}}/>);
  user.is_superadmin=false;
  view.rerender(<ReviewCollections scope={scope}/>);
  expect(screen.getByRole('alert').textContent).toContain('超级管理员');
  user.is_superadmin=true;user.status='INACTIVE';
  view.rerender(<ReviewCollections scope={{...scope,brand:af}}/>);
  expect(api).not.toHaveBeenCalled();
});

it('切换品牌后迟到的详情不能覆盖新范围',async()=>{
  let finish!:(item:typeof row)=>void;
  api.mockImplementation(async p=>{
    if(p.includes(row.task_id))return new Promise<typeof row>(done=>{finish=done;});
    if(p.includes('/summary?'))return summary;
    return {...noRecords,items:[p.includes(af)?afRow():row]};
  });
  const view=render(<ReviewCollections scope={scope}/>);
  fireEvent.click(await screen.findByRole('button',{name:/查看任务/}));
  view.rerender(<ReviewCollections scope={{...scope,brand:af}}/>);
  await screen.findByText('test-shop');
  await act(async()=>{finish(row);});
  expect(screen.queryByRole('region',{name:'复查任务详情'})).toBeNull();
  expect(within(screen.getByRole('table',{name:'复查任务列表'})).queryByText('fixture-shop')).toBeNull();
});

it('挂起读取有时间上限，不能伪装空数据',async()=>{
  vi.useFakeTimers();
  api.mockImplementation(()=>new Promise<never>(()=>{}));
  render(<ReviewCollections scope={scope}/>);
  await act(async()=>{await vi.advanceTimersByTimeAsync(10000);});
  expect(screen.getAllByRole('alert')).toHaveLength(2);
  expect(api.mock.calls.every(([,opts])=>opts?.signal?.aborted)).toBe(true);
  expect(screen.queryByText('当前范围没有复查任务。')).toBeNull();
});

it('三品牌读取真实格式的上传回执时间与审计，不推测员工确认状态',async()=>{
  const receipts={source_state:'AVAILABLE',truncated:false,items:[{operation_type:'file.upload',operation_id:'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    state:'COMMITTED',created_at:row.created_at}]};
  const events={source_state:'AVAILABLE',truncated:false,items:[{event_id:'event-01',action:'file.upload',outcome:'success',occurred_at:row.created_at}]};
  api.mockImplementation(async p=>p.includes('/summary?')?summary:p.includes(row.task_id)?
    {...row,trace:{...trace,operation_receipts:receipts,audit_events:events}}:{...noRecords,items:[row]});
  render(<ReviewCollections scope={scope}/>);
  fireEvent.click(await screen.findByRole('button',{name:/查看任务/}));
  await screen.findByText(/已生效.*aaaaaaaa-bbbb/);
  expect(screen.getByText(/上传文件.*记录成功.*event-01/)).toBeTruthy();
  expect(screen.queryByText(/员工已确认/)).toBeNull();
});

it.each([{date_basis:'business_completed'},{exception_count:26},{outcomes:{PASS:1,FAIL:1,UNKNOWN:1}},
  {technical_failure_count:2},{collection_unknown:-1},{archive_unknown:1}])('汇总字段不可信时保留同范围内已校验的列表 %j',async bad=>{
  api.mockImplementation(async p=>p.includes('/summary?')?{...summary,...bad}:{...noRecords,items:[row]});
  render(<ReviewCollections scope={scope}/>);
  await screen.findByText('重读统计');
  expect(screen.queryByText('25')).toBeNull();
  expect(screen.getByText('fixture-shop')).toBeTruthy();
});

it.each([[row,row],[{...row,created_at:'2026-12-10T16:00:00Z'}],[{...row,binding_state:'REVOKED'}]].map(items=>({items})))(
  '重复任务、跨日或撤销绑定却声称有结论时拒绝列表 %#',async({items})=>{
    api.mockImplementation(async p=>p.includes('/summary?')?summary:{...noRecords,items});
    render(<ReviewCollections scope={scope}/>);
    await screen.findByRole('alert');
    expect(screen.queryByText('fixture-shop')).toBeNull();
    expect(screen.queryByText('当前范围没有复查任务。')).toBeNull();
  });

it('并发请求中明细拒绝其他员工的同名任务，不带入单笔处理',async()=>{
  api.mockImplementation(async p=>p.includes('/summary?')?summary:p.includes('af-test?')?
    {...basis,...afRow(),employee_id:'another'}:{...noRecords,items:[afRow()]});
  render(<ReviewCollections scope={{...scope,brand:af}} checkExecution={()=><span>收尾</span>}/>);
  fireEvent.click(await screen.findByRole('button',{name:/查看任务/}));
  await screen.findByText('重读详情');
  expect(screen.queryByText('another')).toBeNull();
  expect(screen.queryByText('收尾')).toBeNull();
});

it('列表点击员工会在列表和汇总中同时限定本人，清空恢复品牌范围',async()=>{
  api.mockImplementation(async p=>p.includes('/summary?')?summary:{...noRecords,items:[row]});
  render(<ReviewCollections scope={scope}/>);
  fireEvent.click(await screen.findByRole('button',{name:/仅查看此员工/}));
  await screen.findByText('fixture-shop');
  expect(api.mock.calls.slice(-2).every(([p])=>options(p).get('employee_id')===row.employee_id)).toBe(true);
  click('重置');await screen.findByText('fixture-shop');
  expect(api.mock.calls.slice(-2).every(([p])=>!options(p).has('employee_id'))).toBe(true);
});

it.each([af,scope.brand])('复查生命周期审计共用中文动作，未知和原型名称不泄漏内部码 %s',async brand=>{
  const actions=[
    ['review_start.approve','确认复查任务'],['review_start.poll','员工机查询待领任务'],
    ['review_session.approve','批准复查会话'],['review_session.redeem','员工机接收授权'],
    ['execution.claim','领取执行任务'],['lease.renew','延长任务领取有效期'],
    ['execution.event','更新任务执行状态'],['expiry','记录任务到期'],
    ['schedule.dispatch','定时任务已派发'],['schedule.cancel','取消定时计划'],['schedule.block','定时任务受阻'],
    ['execution.closure','记录执行结束'],['review_closure.register','登记采集停止证明'],
    ['review_recovery.unlock','解除复查店铺占用'],['review_recovery.cancel','取消未领取的复查任务'],
    ['review_closure.release','确认采集结束'],['review_recovery.release','核实采集已停止并释放占用'],
  ];
  const codes=[...actions.map(([key])=>'automation.'+key),'constructor','toString','unknown.action'];
  const audit_events={source_state:'AVAILABLE',truncated:false,items:codes.map((action,i)=>({
    event_id:'event-'+i,action,occurred_at:row.created_at,outcome:'success',
  }))};
  const item=brand===af?afRow():row;
  api.mockImplementation(async p=>p.includes('/summary?')?summary:p.includes('/'+item.task_id+'?')?
    {...basis,...item,trace:{...trace,audit_events}}:{...noRecords,items:[item]});
  render(<ReviewCollections scope={{...scope,brand}}/>);
  fireEvent.click(await screen.findByRole('button',{name:/查看任务/}));
  fireEvent.click(await screen.findByText('关联回执与审计'));
  const history=screen.getByRole('region',{name:'复查任务详情'}).textContent??'';
  for(const [,label] of actions)expect(history).toContain(label);
  for(const code of codes)expect(history).not.toContain(code);
  expect(history.match(/其他操作/g)).toHaveLength(3);
});

const ritualsBrand='6fda585d42e1e842fcdc26a34888c3be';
const ritualsApp='rituals-price-audit';
const ritualsTask={...row,brand_id:ritualsBrand,application_id:ritualsApp,shop_id:'sit-rituals-review',
  operation:'price',state:'INCOMPLETE',outcome:'INCOMPLETE',file_archive:{state:'VERIFIED'}};
const ritualsStats={...summary,total:28,outcomes:{...summary.outcomes,INCOMPLETE:3},collection_complete:25,
  collection_incomplete:1,result_count:24,archive_verified:23,archive_unknown:3,technical_failure_count:3,exception_count:4};
it('碧柔人工核验未完成的数量可以高于技术异常数量',async()=>{
  api.mockImplementation(async path=>path.includes('/summary?')?{...ritualsStats,technical_failure_count:1}:noRecords);
  render(<ReviewCollections scope={{...scope,brand:'f394db42f21dc0b14546113c6bad3224'}}/>);
  expect(await screen.findByText('28')).toBeTruthy();
  expect(screen.getByText('核验不完整',{selector:'dt'}).nextElementSibling?.textContent).toBe('3');
});
it('Rituals 的不完整结论、待核对、采集与归档分别统计，详情使用同一应用',async()=>{
  api.mockImplementation(async path=>path.includes('/summary?')?ritualsStats:path.includes('/'+row.task_id+'?')?ritualsTask:
    {...basis,items:[ritualsTask],next_cursor:null});
  render(<ReviewCollections scope={{...scope,brand:ritualsBrand}}/>);
  expect(screen.getByRole('heading',{name:'Rituals 上新价格复查'})).toBeTruthy();
  expect(await screen.findByText('28')).toBeTruthy();
  expect(screen.getByText('核验不完整',{selector:'dt'}).nextElementSibling?.textContent).toBe('3');
  expect(screen.getByText('待核对').nextElementSibling?.textContent).toBe('4');
  fireEvent.click(screen.getByText('查看采集、结果和归档统计'));
  expect(screen.getByText(/采集完整 25 笔/)).toBeTruthy();
  expect(screen.getByText(/已出结果 24 笔 · 归档已核验 23 笔/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:/查看任务/}));
  const detail=await screen.findByRole('region',{name:'复查任务详情'});
  expect(await within(detail).findByText('已核验归档')).toBeTruthy();
  expect(within(detail).getByText('小程序、微信小店')).toBeTruthy();
  expect(within(detail).getByText('核验不完整')).toBeTruthy();
  expect(screen.queryByText(ritualsTask.shop_id)).toBeNull();
  expect(api.mock.calls.every(([path])=>path.includes('application_id='+ritualsApp)&&path.includes('brand_id='+ritualsBrand))).toBe(true);
});
it('Rituals 明确返回核验不完整为零时展示零',async()=>{
  api.mockImplementation(async path=>path.includes('/summary?')?{...summary,outcomes:{...summary.outcomes,INCOMPLETE:0}}:
    {...basis,items:[{...ritualsTask,outcome:'FAIL',state:'COMPLETED'}],next_cursor:null});
  render(<ReviewCollections scope={{...scope,brand:ritualsBrand}}/>);
  expect((await screen.findByText('核验不完整',{selector:'dt'})).nextElementSibling?.textContent).toBe('0');
});
it.each([summary,{...ritualsStats,technical_failure_count:2},{...ritualsStats,result_count:21},{...ritualsStats,total:27}])('Rituals 缺少不完整计数或统计不一致时不展示总量',async stats=>{
  api.mockImplementation(async path=>path.includes('/summary?')?stats:{...basis,items:[ritualsTask],next_cursor:null});
  render(<ReviewCollections scope={{...scope,brand:ritualsBrand,application:ritualsApp}}/>);
  expect((await screen.findByRole('alert')).textContent).toContain('复查统计暂不可用');
  expect(screen.queryByText('任务总量')).toBeNull();
  expect(await screen.findByRole('button',{name:/查看任务/})).toBeTruthy();
});

it('管理中心按所选原任务执行编号核实店铺，展开前不读取占用',async()=>{
  const failure={...row,state:'FAILED',execution_id:'original-execution'};
  const query='/automation/review-recovery/original-execution?brand_id='+row.brand_id;
  vi.mocked(coreRequest).mockImplementation(async path=>path===query?{...failure,revision:1,store_held:true,device_status:'OFFLINE',device_suffix:'232323',closure_received:false,last_heartbeat_at:null,can_unlock:false,can_cancel:false,recovery_mode:'NONE'}:
    path.includes('/summary?')?summary:path.includes('/'+row.task_id+'?')?failure:{...basis,items:[failure],next_cursor:null});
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
  const page=(recovery:typeof held)=>({...basis,items:[{...original,recovery}],next_cursor:null});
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
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?summary:{...basis,items,next_cursor:'page-two'});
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

it('人工取消排队任务不计为人工解锁',async()=>{
  const cancelled={...row,recovery:{state:'CANCELLED',device_suffix:'',store_held:false,recovery_mode:'MANUAL'}};
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?summary:{...basis,items:[cancelled],next_cursor:null});
  render(<ReviewCollections scope={scope}/>);
  await screen.findByText('人工取消');
  expect(screen.getByRole('status').textContent).toContain('人工解锁 0');
  expect(screen.getByRole('status').textContent).toContain('人工取消 1');
});
it('隐藏不符合脱敏格式的设备标识',async()=>{
  const invalid={...row,recovery:{device_suffix:'private-device-id',store_held:true,recovery_mode:'NONE'}};
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?summary:{...basis,items:[invalid],next_cursor:null});
  render(<ReviewCollections scope={scope}/>);
  await screen.findByRole('alert');
  expect(screen.queryByText('private-device-id')).toBeNull();
});


it.each([[af,'ANF0S01'],[hco,'HCO0S01']])('AF/HCO 统计和占用独立显示，已完成仍占店可按原任务核实 %s',async(brand,shop)=>{
  const item={...afRow(brand),state:'COMPLETED',shop_id:shop,
    recovery:{state:'FAILED',device_suffix:'fe0123',store_held:true,recovery_mode:'NONE'}};
  api.mockImplementation(async path=>path.includes('/summary?')?summary:path.includes('/'+item.task_id+'?')?{...basis,...item}:{...basis,items:[item],next_cursor:null});
  render(<ReviewCollections scope={{...scope,brand}}/>);
  await screen.findByText(shop);
  expect(screen.getByRole('status').textContent).toContain('待核实 1');
  expect(api).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button',{name:/查看任务/}));
  await screen.findByText('核实店铺和电脑状态');
  expect(api).toHaveBeenCalledTimes(3);
  expect(api.mock.calls[2][0]).toBe('/admin/review-collections/'+item.task_id+'?brand_id='+brand+'&application_id='+item.application_id+'&date_basis=task_created');
});

it.each([
  ['f394db42f21dc0b14546113c6bad3224','p4-biore-review','碧柔商品复查'],
  ['f'.repeat(32),'p4-aape-price-verification','AAPE 价格核验'],
  ['e'.repeat(32),'p4-nespresso-price-review','雀巢报名价格复查'],
])('%s 核验不完整单独统计和读回',async (brand,application,title)=>{
  const item={...ritualsTask,brand_id:brand,application_id:application,shop_id:'shop-1'};
  api.mockImplementation(async path=>path.includes('/summary?')?ritualsStats:path.includes('/'+row.task_id+'?')?item:
    {...basis,items:[item],next_cursor:null});
  render(<ReviewCollections scope={{...scope,brand,application}}/>);
  await screen.findByRole('heading',{name:title});
  await screen.findByText('28');
  expect(screen.getByText('核验不完整',{selector:'dt'}).nextElementSibling?.textContent).toBe('3');
  fireEvent.click(await screen.findByRole('button',{name:/查看任务/}));
  const detail=await screen.findByRole('region',{name:'复查任务详情'});
  expect(await within(detail).findByText('核验不完整')).toBeTruthy();
  expect(api.mock.calls.every(([path])=>path.includes('application_id='+application)&&path.includes('brand_id='+brand))).toBe(true);
});

it('BAPE 已完成任务即使占用记录显示异常也只读核实',async()=>{
  const item={...row,recovery:{state:'FAILED',device_suffix:'abcd99',store_held:true,recovery_mode:'NONE'}};
  const original={...row,execution_id:'original-exec'};
  api.mockImplementation(async path=>path.includes('/summary?')?summary:path.includes('/'+item.task_id+'?')?original:
    path.includes('/automation/review-recovery/')?{...original,...item.recovery,revision:2,device_status:'OFFLINE',
      closure_received:false,last_heartbeat_at:null,can_unlock:true,can_cancel:false}:{...noRecords,items:[item]});
  render(<ReviewCollections scope={scope}/>);
  fireEvent.click(await screen.findByRole('button',{name:/查看任务/}));
  fireEvent.click(await screen.findByText('核实店铺和电脑状态'));
  await screen.findByText(/本任务占用中/);
  expect(screen.queryByText('强制解锁')).toBeNull();
  expect(api.mock.calls.every(([,opts])=>!opts?.method||opts.method==='GET')).toBe(true);
});

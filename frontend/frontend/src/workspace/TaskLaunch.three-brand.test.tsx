import React from 'react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {ApiError,coreAll,coreRequest} from '../api/core';
import {bioreApp,bioreBrand} from '../api/p4';
import TaskLaunch from './TaskLaunch';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreAll:vi.fn(),coreRequest:vi.fn()}));
const preparation=vi.hoisted(()=>vi.fn());
vi.mock('./EnrolledReview',()=>({default:(props:{flow:{taskName:string;plannedTime:string|null}})=>{preparation(props);return <section aria-label="三品牌准备">{props.flow.taskName}<input aria-label="合成原表" type="file"/></section>;}}));
vi.mock('./PilotReview',()=>({default:(props:{flow:{taskName:string;plannedTime:string|null}})=>{preparation(props);return <section aria-label="三品牌准备">{props.flow.taskName}<input aria-label="合成原表" type="file"/></section>;}}));
vi.mock('./BioreReview',()=>({default:(props:unknown)=>{preparation(props);return <section aria-label="碧柔准备"/>;}}));
const scopes=[
  ['b3fcfcc319ba669fae2a92780cc62601','p4-bape-price-verification'],
  ['842552234f8c9496f6c55ba2359ae221','p4-rapido-review'],
  ['44fb5b8cf9f4700a8ca57bd06605377e','p4-columbia-review'],
];
beforeEach(()=>{vi.mocked(coreAll).mockResolvedValue([]);vi.stubGlobal('fetch',vi.fn(async()=>Response.json({items:[{shop_id:'synthetic-shop',label:'合成店铺'}]})));});
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.resetAllMocks();});
function open(brand:string,application:string,entry='P4_COLLECTOR_REVIEW',reason='AVAILABLE',upload=true) {
  const app={application_id:application,module_id:'P4',name:'合成复查应用',active:true,revision:1,
    actions:['view','execute',...(upload?['file.upload']:[])]};
  vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/workbench-task-entry')?
    {brand_id:brand,application_id:application,module_id:'P4',entry,reason} as never:path.startsWith('/me/task-notification-self')?{state:'AVAILABLE',items:[{recipient_id:'e18796eb-9547-4ac2-a61a-06c742e7743e',display_name:'合成接收人'}],has_more:false} as never:{items:[],next_cursor:null} as never);
  render(<MemoryRouter initialEntries={['/workspace/create?'+new URLSearchParams({brand_id:brand,module:'P4',application_id:application})]}>
    <TaskLaunch employee="fixture-owner" brand={brand} apps={[app]} directory={{brands:[{brand_id:brand,name:'合成品牌',status:'ACTIVE',access_epoch:1,revision:1}]}} onClose={vi.fn()}/>
  </MemoryRouter>);
  fireEvent.change(screen.getByRole('textbox',{name:'任务名称'}),{target:{value:'保留本次任务设置'}});
  fireEvent.click(screen.getByRole('checkbox',{name:/通过飞书/}));
}
it.each([
  ['a'.repeat(32),'p4-aape-price-verification','P4_COLLECTOR_REVIEW'],
  ['b'.repeat(32),'p4-nespresso-price-review','P4_COLLECTOR_REVIEW'],
  [bioreBrand,bioreApp,'BIORE_REVIEW'],
])('从工作站创建任务进入原应用准备，沿用员工和任务名且不提前派发 %s %s',async(brand,application,entry)=>{
  open(brand,application,entry);
  await screen.findByText('当前应用暂无可用模板。');
  expect(screen.getByText(/仍需原环境/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  const biore=application===bioreApp;
  await screen.findByRole('region',{name:biore?'碧柔准备':'三品牌准备'});
  expect(preparation.mock.calls.at(-1)![0]).toMatchObject(biore
    ?{employee:'fixture-owner',initialTaskName:'保留本次任务设置'}
    :{employeeId:'fixture-owner',brandId:brand,applicationId:application,flow:{taskName:'保留本次任务设置'}});
  expect(vi.mocked(coreRequest).mock.calls.every(([,options])=>!options?.method||options.method==='GET')).toBe(true);
  sessionStorage.clear();
});
it.each(scopes)('原弹窗打开三品牌准备并保留名称和定时，不创建执行：%s',async(brand,application)=>{
  open(brand,application);
  await screen.findByText('当前应用暂无可用模板。');
  fireEvent.click(screen.getByRole('radio',{name:'定时执行'}));
  fireEvent.change(screen.getByLabelText('计划执行时间'),{target:{value:'2099-01-01T16:00'}});
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  await screen.findByRole('region',{name:'三品牌准备'});
  expect(preparation.mock.calls.at(-1)![0].flow).toMatchObject({taskName:'保留本次任务设置',plannedTime:expect.stringContaining('2099-01-01')});
  expect(vi.mocked(coreRequest).mock.calls.every(([,options])=>!options?.method||options.method==='GET')).toBe(true);
});
it('未登记范围仍按服务端未开放处理',async()=>{
  open(...scopes[1] as [string,string],'','NOT_RELEASED');
  await screen.findByText('该应用暂未开放任务执行。');
  expect(screen.queryByText(/是否支持 Chrome 采集/)).toBeNull();
  expect(screen.getByRole('button',{name:'创建任务'}).hasAttribute('disabled')).toBe(true);
});
it.each<[string,string,boolean]>([[scopes[0][0],scopes[1][1],true],[scopes[1][0],scopes[1][1],false]])('拒绝错品牌应用或缺上传权限的AVAILABLE响应：%s',async(brand,application,upload)=>{
  open(brand,application,'P4_COLLECTOR_REVIEW','AVAILABLE',upload);
  await screen.findByText('暂时无法核对应用状态。');
  expect(screen.getByRole('button',{name:'创建任务'}).hasAttribute('disabled')).toBe(true);
});

it.each(scopes)('本人提醒随同名称传入三品牌准备，不在打开准备时发送消息：%s',async(brand,application)=>{
  open(brand,application);await screen.findByText('当前应用暂无可用模板。');
  fireEvent.click(screen.getByRole('checkbox',{name:/通过飞书/}));
  expect((await screen.findByRole('checkbox',{name:/本人/}) as HTMLInputElement).checked).toBe(true);
  expect(screen.getByRole('searchbox',{name:'添加接收人'})).toBeTruthy();
  await waitFor(()=>expect(screen.getByRole('button',{name:'创建任务'}).hasAttribute('disabled')).toBe(false));
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));await screen.findByRole('region',{name:'三品牌准备'});
  expect(preparation.mock.calls.at(-1)![0].flow.notification).toEqual({enabled:true,kind:'person',include_result:true,recipient_id:'e18796eb-9547-4ac2-a61a-06c742e7743e'});
  expect(vi.mocked(coreRequest).mock.calls.every(([,options])=>!options?.method||options.method==='GET')).toBe(true);
});
it.each(scopes)('定时复查只将结果名单传入准备，提前提醒由服务端发给本人：%s',async(brand,app)=>{
  open(brand,app);
  await screen.findByText('当前应用暂无可用模板。');
  fireEvent.click(screen.getByLabelText('定时执行'));
  fireEvent.change(screen.getByLabelText('计划执行时间'),{target:{value:'2099-01-01T16:00'}});
  expect(screen.queryByLabelText('提醒时间（自定义）')).toBeNull();
  expect(screen.getByText(/执行前 5 分钟/)).toBeTruthy();
  fireEvent.click(screen.getByLabelText('通过飞书发送复查结果'));
  await screen.findByRole('checkbox',{name:/本人/});
  const extra=crypto.randomUUID();
  vi.mocked(coreRequest).mockResolvedValueOnce({state:'AVAILABLE',items:[{recipient_id:extra,display_name:'合成同事',employee_number:'0007'}],has_more:false});
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'0007'}});
  fireEvent.click(await screen.findByRole('checkbox',{name:/合成同事.*0007/}));
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  await screen.findByRole('region',{name:'三品牌准备'});
  expect(preparation.mock.calls.at(-1)![0].flow.notification).toEqual({enabled:true,kind:'person',include_result:true,
    recipient_id:'e18796eb-9547-4ac2-a61a-06c742e7743e',additional_recipient_ids:[extra]});
  expect(vi.mocked(coreRequest).mock.calls.every(([,options])=>!options?.method||options.method==='GET')).toBe(true);
});
async function openShopPreparation(){
  open(scopes[1][0],scopes[1][1]);await screen.findByText('当前应用暂无可用模板。');
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
}
it('读取未完成时明确显示加载，不显示未登记',async()=>{
  vi.stubGlobal('fetch',vi.fn(()=>new Promise(()=>{})));
  await openShopPreparation();
  await screen.findByText('正在读取已登记店铺…');
  expect(screen.queryByText('此应用尚未登记可用店铺。')).toBeNull();
});
it('合法空店铺显示未登记并允许重读',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({items:[]})));
  await openShopPreparation();await screen.findByText('此应用尚未登记可用店铺。');
  expect(preparation).not.toHaveBeenCalled();
  expect(screen.getByRole('button',{name:'重新读取店铺'})).toBeTruthy();
});
it('网络错误保留失败反馈，重读成功后进入原准备',async()=>{
  const fetcher=vi.fn().mockRejectedValueOnce(TypeError('synthetic network')).mockResolvedValue(Response.json({items:[{shop_id:'synthetic-shop',label:'店铺'}]}));
  vi.stubGlobal('fetch',fetcher);await openShopPreparation();
  await screen.findByText('店铺信息读取失败，请重试。');
  expect(preparation).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'重新读取店铺'}));
  await screen.findByRole('region',{name:'三品牌准备'});expect(fetcher).toHaveBeenCalledTimes(2);
});
it.each([401,403,404])('店铺授权失效关闭创建且不重复读取：%s',async status=>{
  const fetcher=vi.fn(async()=>Response.json({},{status}));vi.stubGlobal('fetch',fetcher);
  await openShopPreparation();await screen.findByText('当前账号无权使用该应用创建任务。');
  await waitFor(()=>expect(screen.getByRole('button',{name:'创建任务'}).hasAttribute('disabled')).toBe(true));
  expect(preparation).not.toHaveBeenCalled();expect(fetcher).toHaveBeenCalledTimes(1);
});


it.each(scopes)('同范围定时核权期间保留原组件文件，核权恢复不重挂，撤权后清除：%s',async(brand,application)=>{
  const entry={brand_id:brand,application_id:application,module_id:'P4',entry:'P4_COLLECTOR_REVIEW',reason:'AVAILABLE'};
  vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/workbench-task-entry')?entry as never:{items:[],next_cursor:null} as never);
  const app={application_id:application,module_id:'P4',name:'合成复查应用',active:true,revision:1,actions:['view','execute','file.upload']};
  const ui=(snapshot:object,loading=false,granted=true,owner="fixture-owner")=><MemoryRouter initialEntries={['/workspace/create?'+new URLSearchParams({brand_id:brand,module:'P4',application_id:application})]}><TaskLaunch employee={owner} brand={brand} apps={loading?[]:[{...app,actions:granted?app.actions:['view']}]} directory={{brands:loading?[]:[{brand_id:brand,name:'合成品牌',status:'ACTIVE',access_epoch:1,revision:1}],accessSnapshot:snapshot,loading}} onClose={vi.fn()}/></MemoryRouter>;
  const view=render(ui({}));
  fireEvent.change(screen.getByRole('textbox',{name:'任务名称'}),{target:{value:'保留同一准备'}});
  fireEvent.click(screen.getByRole('checkbox',{name:/通过飞书/}));
  await screen.findByText('当前应用暂无可用模板。');fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  const region=await screen.findByRole('region',{name:'三品牌准备'}),input=screen.getByLabelText('合成原表') as HTMLInputElement;
  const file=new File(['synthetic'],'same.xlsx');fireEvent.change(input,{target:{files:[file]}});
  vi.useFakeTimers();setTimeout(()=>view.rerender(ui({},true)),60000);act(()=>vi.advanceTimersByTime(60000));vi.useRealTimers();
  expect(region.isConnected).toBe(true);expect(region.closest('[hidden]')).toBeTruthy();
  expect(preparation.mock.calls.at(-1)![0].suspended).toBe(true);
  view.rerender(ui({}));
  await waitFor(()=>expect(preparation.mock.calls.at(-1)![0].suspended).toBe(false));
  expect(await screen.findByRole('region',{name:'三品牌准备'})).toBe(region);
  expect(screen.getByLabelText('合成原表')).toBe(input);expect(input.files?.[0]).toBe(file);
  view.rerender(ui({},false,false));
  expect(region.isConnected).toBe(false);
  view.rerender(ui({}));await screen.findByText('当前应用暂无可用模板。');
  expect(screen.queryByRole('region',{name:'三品牌准备'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));const reopened=await screen.findByRole('region',{name:'三品牌准备'});
  view.rerender(ui({},false,true,'other-owner'));expect(reopened.isConnected).toBe(false);
  await screen.findByText('当前应用暂无可用模板。');expect(screen.queryByRole('region',{name:'三品牌准备'})).toBeNull();
});


it('已打开准备后的实际403会清除旧组件文件，恢复授权不会自动复活旧准备',async()=>{
  const [brand,application]=scopes[1];let denied=false;
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path.startsWith('/me/workbench-task-entry')){if(denied)throw new ApiError(403,'PERMISSION_DENIED');return {brand_id:brand,application_id:application,module_id:'P4',entry:'P4_COLLECTOR_REVIEW',reason:'AVAILABLE'} as never;}
    return {items:[],next_cursor:null} as never;
  });
  const app={application_id:application,module_id:'P4',name:'合成复查应用',active:true,revision:1,actions:['view','execute','file.upload']};
  const ui=(snapshot:object)=><MemoryRouter initialEntries={['/workspace/create?'+new URLSearchParams({brand_id:brand,module:'P4',application_id:application})]}><TaskLaunch employee="fixture-owner" brand={brand} apps={[app]} directory={{brands:[{brand_id:brand,name:'合成品牌',status:'ACTIVE',access_epoch:1,revision:1}],accessSnapshot:snapshot}} onClose={vi.fn()}/></MemoryRouter>;
  const view=render(ui({}));fireEvent.change(screen.getByRole('textbox',{name:'任务名称'}),{target:{value:'合成准备'}});fireEvent.click(screen.getByRole('checkbox',{name:/通过飞书/}));await screen.findByText('当前应用暂无可用模板。');fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  const region=await screen.findByRole('region',{name:'三品牌准备'});denied=true;view.rerender(ui({}));
  await screen.findByText('当前账号无权使用该应用创建任务。');expect(region.isConnected).toBe(false);
  denied=false;view.rerender(ui({}));await screen.findByText('当前应用暂无可用模板。');expect(screen.queryByRole('region',{name:'三品牌准备'})).toBeNull();
});


it.each([503,'network'] as const)('已核准同scope重核遇%s保原DOM文件并暂停写，仅重新核对成功后恢复',async failure=>{
  const [brand,application]=scopes[1];let broken=false;
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path.startsWith('/me/workbench-task-entry')){
      if(broken)throw failure==='network'?TypeError('synthetic offline'):new ApiError(503,'SERVICE_UNAVAILABLE');
      return {brand_id:brand,application_id:application,module_id:'P4',entry:'P4_COLLECTOR_REVIEW',reason:'AVAILABLE'} as never;
    }
    return {items:[],next_cursor:null} as never;
  });
  const app={application_id:application,module_id:'P4',name:'合成复查应用',active:true,revision:1,actions:['view','execute','file.upload']};
  const ui=(snapshot:object)=><MemoryRouter initialEntries={['/workspace/create?'+new URLSearchParams({brand_id:brand,module:'P4',application_id:application})]}><TaskLaunch employee="fixture-owner" brand={brand} apps={[app]} directory={{brands:[{brand_id:brand,name:'合成品牌',status:'ACTIVE',access_epoch:1,revision:1}],accessSnapshot:snapshot}} onClose={vi.fn()}/></MemoryRouter>;
  const view=render(ui({}));fireEvent.change(screen.getByRole('textbox',{name:'任务名称'}),{target:{value:'失败时保留原准备'}});fireEvent.click(screen.getByRole('checkbox',{name:/通过飞书/}));await screen.findByText('当前应用暂无可用模板。');fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  const region=await screen.findByRole('region',{name:'三品牌准备'}),input=screen.getByLabelText('合成原表') as HTMLInputElement,file=new File(['synthetic'],'same.xlsx');fireEvent.change(input,{target:{files:[file]}});
  broken=true;view.rerender(ui({}));await screen.findByText('暂时无法核对应用状态。');
  expect(region.isConnected).toBe(true);expect(region.closest('[hidden][inert]')).toBeTruthy();expect(preparation.mock.calls.at(-1)![0].suspended).toBe(true);
  const writes=()=>vi.mocked(coreRequest).mock.calls.filter(([,o])=>o?.method&&o.method!=='GET');expect(writes()).toHaveLength(0);
  broken=false;fireEvent.click(screen.getByRole('button',{name:'重新核对'}));
  await waitFor(()=>expect(preparation.mock.calls.at(-1)![0].suspended).toBe(false));
  expect(await screen.findByRole('region',{name:'三品牌准备'})).toBe(region);expect(screen.getByLabelText('合成原表')).toBe(input);expect(input.files?.[0]).toBe(file);expect(writes()).toHaveLength(0);
});

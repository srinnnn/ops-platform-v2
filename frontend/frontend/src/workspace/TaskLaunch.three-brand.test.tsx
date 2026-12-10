import React from 'react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {coreAll,coreRequest} from '../api/core';
import TaskLaunch from './TaskLaunch';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreAll:vi.fn(),coreRequest:vi.fn()}));
const preparation=vi.hoisted(()=>vi.fn());
vi.mock('./EnrolledReview',()=>({default:(props:{flow:{taskName:string;plannedTime:string|null}})=>{preparation(props);return <section aria-label="三品牌准备">{props.flow.taskName}</section>;}}));
vi.mock('./PilotReview',()=>({default:(props:{flow:{taskName:string;plannedTime:string|null}})=>{preparation(props);return <section aria-label="三品牌准备">{props.flow.taskName}</section>;}}));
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
    {brand_id:brand,application_id:application,module_id:'P4',entry,reason} as never:path.startsWith('/me/task-notification-recipients')?{state:'AVAILABLE',items:[{recipient_id:'e18796eb-9547-4ac2-a61a-06c742e7743e',display_name:'合成接收人'}],has_more:false} as never:{items:[],next_cursor:null} as never);
  render(<MemoryRouter initialEntries={['/workspace/create?'+new URLSearchParams({brand_id:brand,module:'P4',application_id:application})]}>
    <TaskLaunch employee="fixture-owner" brand={brand} apps={[app]} directory={{brands:[{brand_id:brand,name:'合成品牌',status:'ACTIVE',access_epoch:1,revision:1}]}} onClose={vi.fn()}/>
  </MemoryRouter>);
  fireEvent.change(screen.getByRole('textbox',{name:'任务名称'}),{target:{value:'保留本次任务设置'}});
  fireEvent.click(screen.getByRole('checkbox',{name:'通过飞书发送执行提醒和需要人工介入的通知'}));
}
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
  expect(screen.getByRole('button',{name:'创建任务'}).hasAttribute('disabled')).toBe(true);
});
it.each<[string,string,boolean]>([[scopes[0][0],scopes[1][1],true],[scopes[1][0],scopes[1][1],false]])('拒绝错品牌应用或缺上传权限的AVAILABLE响应：%s',async(brand,application,upload)=>{
  open(brand,application,'P4_COLLECTOR_REVIEW','AVAILABLE',upload);
  await screen.findByText('暂时无法核对应用状态。');
  expect(screen.getByRole('button',{name:'创建任务'}).hasAttribute('disabled')).toBe(true);
});

it('原提醒接收对象随同名称传入准备，不在打开准备时发送消息',async()=>{
  open(scopes[1][0],scopes[1][1]);await screen.findByText('当前应用暂无可用模板。');
  fireEvent.click(screen.getByRole('checkbox',{name:'通过飞书发送执行提醒和需要人工介入的通知'}));
  fireEvent.change(screen.getByRole('searchbox',{name:'选择接收对象'}),{target:{value:'合成接收人'}});
  fireEvent.click(await screen.findByRole('button',{name:'合成接收人'}));
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));await screen.findByRole('region',{name:'三品牌准备'});
  expect(preparation.mock.calls.at(-1)![0].flow.notification).toEqual({enabled:true,kind:'person',recipient_id:'e18796eb-9547-4ac2-a61a-06c742e7743e'});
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

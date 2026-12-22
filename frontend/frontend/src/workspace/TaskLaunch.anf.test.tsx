import React from 'react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {ApiError,coreAll,coreRequest} from '../api/core';
import TaskLaunch from './TaskLaunch';
import type {AnfScope} from '../api/anfReview';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreAll:vi.fn(),coreRequest:vi.fn()}));
const preparation=vi.hoisted(()=>vi.fn());
vi.mock('./AnfReviewPreparation',()=>({default:(props:{scope:AnfScope;taskName:string})=>{preparation(props);return <section aria-label="AF HCO 准备入口">{props.scope.shop_id} · {props.taskName}</section>;}}));
const af='e4df136a99874a164cf5910e8f8921c9',hco='ac21743329a6a4f80f7be4438c19c5ef';
const app={application_id:'p4-anf-hco-review',module_id:'P4',name:'AF/HCO 活动复查',actions:['view','execute','file.upload'],active:true,revision:1};
beforeEach(()=>{vi.mocked(coreAll).mockResolvedValue([]);});
afterEach(()=>{cleanup();vi.resetAllMocks();});
async function open(brandId:string,entry:string,actions=app.actions,reason='AVAILABLE') {
  const brand={brand_id:brandId,name:brandId===af?'AF':'HCO',status:'ACTIVE',access_epoch:1,revision:1};
  vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/workbench-task-entry')?
    {brand_id:brandId,application_id:app.application_id,module_id:'P4',entry,reason} as never:{items:[],next_cursor:null} as never);
  render(<MemoryRouter initialEntries={[`/workspace/create?brand_id=${brandId}&module=P4&application_id=${app.application_id}`]}>
    <TaskLaunch employee="fixture-owner" brand={brandId} apps={[{...app,actions}]} directory={{brands:[brand]}} onClose={vi.fn()}/>
  </MemoryRouter>);
  fireEvent.change(screen.getByRole('textbox',{name:'任务名称'}),{target:{value:'本次活动复查'}});
  fireEvent.click(screen.getByRole('checkbox',{name:/通过飞书/}));
}
it.each([[af,'ANF0S01'],[hco,'HCO0S01']])('已发布精确品牌在原创建弹窗打开准备，不自动创建执行：%s',async (brand,shop)=>{
  await open(brand,'ANF_HCO_REVIEW');
  await screen.findByText('暂无已保存的工作流模板。');
  expect(screen.getByText(/必填 Brand 和商品编号.*商品编码或 KIC.*Price Flag 和促销生效时间可选/)).toBeTruthy();
  const link = screen.getByRole('link',{name:'下载标准核验模板（Excel）'});
  expect(link.getAttribute('href')).toBe('/assets/anf-review/AF-HCO-Review-89db0cf1f3c3.xlsx');
  expect(link.getAttribute('download')).toBe('AF-HCO-标准核验模板.xlsx');
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  expect((await screen.findByRole('region',{name:'AF HCO 准备入口'})).textContent).toBe(shop+' · 本次活动复查');
  expect(vi.mocked(coreRequest).mock.calls.every(([,options])=>!options?.method||options.method==='GET')).toBe(true);
});

it.each([
  {brandId:af,scenario:'失权'},
  {brandId:hco,scenario:'同名换绑'},
  {brandId:af,scenario:'关闭通知'},
])('建单前刷新权限，逐人核对后原样进入准备，禁止静默改收件人 $brandId $scenario',async({brandId,scenario})=>{
  const brand={brand_id:brandId,name:brandId===af?'AF':'HCO',status:'ACTIVE',access_epoch:1,revision:1};
  const person=(display_name:string)=>({display_name,recipient_id:crypto.randomUUID()});
  const owner=person('合成本人'),first=person('合成同事甲'),second=person('合成同事乙');
  let employees=[first,second],lookups=0,hold:Promise<void>|undefined;
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path.startsWith('/me/workbench-task-entry?'))return {brand_id:brandId,application_id:app.application_id,
      module_id:'P4',entry:'ANF_HCO_REVIEW',reason:'AVAILABLE'} as never;
    if(path.startsWith('/me/task-notification-self?'))return {state:'AVAILABLE',items:[owner],has_more:false} as never;
    if(path.startsWith('/me/task-notification-employees?')){
      lookups++;
      await hold;
      return {state:'AVAILABLE',items:employees,has_more:false} as never;
    }
    return {items:[],next_cursor:null} as never;
  });
  const snapshots=Array.from({length:7},(_,revision)=>({revision}));
  const launch=(revision:number,loading=false,refreshing=false)=><MemoryRouter initialEntries={['/workspace/create?brand_id='+brandId+'&module=P4&application_id='+app.application_id]}>
    <TaskLaunch employee="fixture-owner" brand={brandId} apps={loading?[]:[app]} onClose={vi.fn()}
      directory={{brands:[brand],loading,refreshing,accessSnapshot:loading?undefined:snapshots[revision]}}/>
  </MemoryRouter>;
  const view=render(launch(1));
  const submit=()=>screen.getByRole('button',{name:'创建任务'});
  const blocked=()=>{
    expect(submit().hasAttribute('disabled')).toBe(true);
    fireEvent.keyDown(screen.getByRole('searchbox'),{key:'Enter'});
    fireEvent.click(submit());
    expect(preparation).not.toHaveBeenCalled();
  };
  const ready=async()=>{
    await waitFor(()=>expect(submit().hasAttribute('disabled')).toBe(false));
    expect(screen.getByRole('checkbox',{name:/合成本人/,checked:false})).toBeTruthy();
    for(const peer of [first,second])expect(screen.getByRole('checkbox',{name:peer.display_name,checked:true})).toBeTruthy();
  };
  fireEvent.change(screen.getByRole('textbox',{name:'任务名称'}),{target:{value:'核对名单'}});
  fireEvent.click(await screen.findByRole('checkbox',{name:/合成本人/,checked:true}));
  const search=screen.getByRole('searchbox',{name:'添加接收人'});
  fireEvent.change(search,{target:{value:'同事'}});
  for(const peer of [second,first])fireEvent.click(await screen.findByRole('checkbox',{name:peer.display_name}));
  fireEvent.change(search,{target:{value:''}});
  await ready();

  let release!:()=>void;
  hold=new Promise<void>(resolve=>{release=resolve;});
  const before=lookups;
  view.rerender(launch(1,false,true));
  blocked();
  expect(screen.queryByText(first.display_name)).toBeNull();
  view.rerender(launch(2));
  await waitFor(()=>expect(lookups).toBeGreaterThan(before));
  blocked();
  await act(async()=>{release();await hold;});
  await ready();

  view.rerender(launch(3,true));
  blocked();
  employees=scenario==='同名换绑'?[first,person(second.display_name)]:[first];
  const previous=lookups;
  await act(async()=>{view.rerender(launch(4));});
  expect(lookups).toBeGreaterThan(previous);
  blocked();
  if(scenario==='关闭通知'){
    fireEvent.click(screen.getByRole('checkbox',{name:/通过飞书/,checked:true}));
    await waitFor(()=>expect(submit().hasAttribute('disabled')).toBe(false));
  }else{
    employees=[first,second];
    view.rerender(launch(5));
    await ready();
  }
  fireEvent.click(submit());
  await screen.findByRole('region',{name:'AF HCO 准备入口'});
  const props=preparation.mock.calls.at(-1)![0];
  expect(props.taskName).toBe('核对名单');
  expect(props.notification).toEqual(scenario==='关闭通知'?undefined:{
    enabled:true,kind:'person',recipient_id:second.recipient_id,additional_recipient_ids:[first.recipient_id],include_result:true,
  });
  expect(vi.mocked(coreRequest).mock.calls.every(([,opts])=>!opts?.method||opts.method==='GET')).toBe(true);
  if(scenario==='关闭通知')return;

  // Returning to settings must recheck the draft, not silently default to self.
  const beforeBack=lookups;
  await act(async()=>props.onBack());
  await ready();
  expect(lookups).toBeGreaterThan(beforeBack);
  fireEvent.click(submit());
  await screen.findByRole('region',{name:'AF HCO 准备入口'});
  await act(async()=>preparation.mock.calls.at(-1)![0].onDenied(new ApiError(403,'PERMISSION_DENIED')));
  fireEvent.click(await screen.findByRole('checkbox',{name:/通过飞书/,checked:true}));
  view.rerender(launch(6));
  await waitFor(()=>expect(submit().hasAttribute('disabled')).toBe(false));
  expect(screen.queryByRole('region',{name:'AF HCO 准备入口',hidden:true})).toBeNull();
  fireEvent.click(submit());
  await screen.findByRole('region',{name:'AF HCO 准备入口'});
  expect(preparation.mock.calls.at(-1)![0].notification).toBeUndefined();
});
it('没有上传权限不能跳到原表写入准备',async ()=>{
  await open(af,'ANF_HCO_REVIEW',['view','execute']);
  await screen.findByText('暂无已保存的工作流模板。');
  expect(screen.queryByRole('link',{name:/标准核验模板/})).toBeNull();
  expect(screen.getByText('当前账号缺少复查原表上传权限。')).toBeTruthy();
  expect(screen.getByRole('button',{name:'创建任务'}).hasAttribute('disabled')).toBe(true);
});
it('目录存在不等于已发布，历史未发布范围不能加载准备表单',async ()=>{
  await open(af,'',app.actions,'NOT_RELEASED');
  await screen.findByText('该应用暂未开放任务执行。');
  expect(screen.getByRole('button',{name:'创建任务'}).hasAttribute('disabled')).toBe(true);
  expect(screen.queryByRole('region',{name:'AF HCO 准备入口'})).toBeNull();
});
it.each([af,hco])('执行服务尚未配置或不可用时保留明确状态，不打开原表准备：%s',async brand=>{
  await open(brand,'',app.actions,'DEPENDENCY_UNAVAILABLE');
  await screen.findByText('该应用的执行服务暂不可用。');
  expect(screen.getByRole('button',{name:'创建任务'}).hasAttribute('disabled')).toBe(true);
  expect(screen.queryByRole('region',{name:'AF HCO 准备入口'})).toBeNull();
  expect(preparation).not.toHaveBeenCalled();
  expect(vi.mocked(coreRequest).mock.calls.every(([,options])=>!options?.method||options.method==='GET')).toBe(true);
});
it('权限快照刷新重新鉴权，但保留进入准备时确认的原提醒与任务设置',async ()=>{
  const recipient=crypto.randomUUID();
  const brand={brand_id:af,name:'AF',status:'ACTIVE',access_epoch:1,revision:1};
  vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/workbench-task-entry')?
    {brand_id:af,application_id:app.application_id,module_id:'P4',entry:'ANF_HCO_REVIEW',reason:'AVAILABLE'} as never:
    {state:'AVAILABLE',items:[{recipient_id:recipient,display_name:'本机合成接收人'}],has_more:false} as never);
  const renderLaunch=(snapshot:object)=><MemoryRouter initialEntries={[`/workspace/create?brand_id=${af}&module=P4&application_id=${app.application_id}`]}>
    <TaskLaunch employee="fixture-owner" brand={af} apps={[app]} directory={{brands:[brand],accessSnapshot:snapshot}} onClose={vi.fn()}/>
  </MemoryRouter>;
  const view=render(renderLaunch({revision:1}));
  expect((screen.getByRole('radio',{name:'浏览器插件'}) as HTMLInputElement).checked).toBe(true);
  fireEvent.change(screen.getByRole('textbox',{name:'任务名称'}),{target:{value:'本次活动复查'}});
  await screen.findByRole('checkbox',{name:/本机合成接收人/});
  expect(screen.getByRole('searchbox',{name:'添加接收人'})).toBeTruthy();
  expect(vi.mocked(coreRequest).mock.calls.some(([path])=>{
    const request=new URL(path,'https://localhost');
    return request.pathname==='/me/task-notification-self' && request.searchParams.get('brand_id')===af &&
      request.searchParams.get('application_id')===app.application_id;
  })).toBe(true);
  fireEvent.click(screen.getByRole('radio',{name:'员工机'}));
  fireEvent.click(screen.getByRole('radio',{name:'浏览器插件'}));
  expect((screen.getByRole('checkbox',{name:/通过飞书/}) as HTMLInputElement).checked).toBe(true);
  await waitFor(()=>expect(screen.getByRole('button',{name:'创建任务'}).hasAttribute('disabled')).toBe(false));
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  await screen.findByRole('region',{name:'AF HCO 准备入口'});
  const original=preparation.mock.calls.at(-1)![0];
  expect(original.device).toBe('browser');
  expect(original.notification).toEqual({enabled:true,kind:'person',recipient_id:recipient,include_result:true});
  view.rerender(renderLaunch({revision:2}));
  await waitFor(()=>expect(preparation.mock.calls.at(-1)?.[0].suspended).toBe(false));
  expect(preparation.mock.calls.at(-1)![0]).toMatchObject({taskName:'本次活动复查',notification:original.notification});
});
it.each(['执行资格','上传权限'])('重新核权期间隐藏准备数据，明确失去%s后立即卸载准备入口',async denied=>{
  const brand={brand_id:af,name:'AF',status:'ACTIVE',access_epoch:1,revision:1};
  vi.mocked(coreRequest).mockResolvedValue({brand_id:af,application_id:app.application_id,module_id:'P4',entry:'ANF_HCO_REVIEW',reason:'AVAILABLE'} as never);
  const launch=(snapshot:object,actions=app.actions)=><MemoryRouter initialEntries={[`/workspace/create?brand_id=${af}&module=P4&application_id=${app.application_id}`]}>
    <TaskLaunch employee="fixture-owner" brand={af} apps={[{...app,actions}]} directory={{brands:[brand],accessSnapshot:snapshot}} onClose={vi.fn()}/>
  </MemoryRouter>;
  const view=render(launch({revision:1}));
  fireEvent.change(screen.getByRole('textbox',{name:'任务名称'}),{target:{value:'本次活动复查'}});
  fireEvent.click(screen.getByRole('checkbox',{name:/通过飞书/}));
  await waitFor(()=>expect(screen.getByRole('button',{name:'创建任务'}).hasAttribute('disabled')).toBe(false));
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  await screen.findByRole('region',{name:'AF HCO 准备入口'});
  let deny!:(reason:Error)=>void;
  vi.mocked(coreRequest).mockImplementation(()=>new Promise((_resolve,reject)=>{deny=reject;}));
  view.rerender(launch({revision:2}));
  await screen.findByText('正在核对应用执行资格…');
  expect(screen.queryByRole('region',{name:'AF HCO 准备入口'})).toBeNull();
  expect(screen.getByRole('region',{name:'AF HCO 准备入口',hidden:true})).toBeTruthy();
  if(denied==='上传权限'){
    view.rerender(launch({revision:3},['view','execute']));
  }else{
    await act(async()=>deny(new ApiError(403,'PERMISSION_DENIED')));
    await screen.findByText('当前账号无权使用该应用创建任务。');
  }
  expect(screen.queryByRole('region',{name:'AF HCO 准备入口',hidden:true})).toBeNull();
});

it('定时复查自动提醒任务本人，结果收件人单独选择',async()=>{
  await open(af,'ANF_HCO_REVIEW');
  await screen.findByText('暂无已保存的工作流模板。');
  fireEvent.click(screen.getByRole('radio',{name:'定时执行'}));
  expect(screen.queryByLabelText('提醒时间（自定义）')).toBeNull();
  expect(screen.getByText(/执行前 5 分钟/)).toBeTruthy();
  expect(screen.getByLabelText('通过飞书发送复查结果')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'创建任务'}));
  await screen.findByRole('region',{name:'AF HCO 准备入口'});
  expect(preparation.mock.calls.at(-1)![0]).toMatchObject({device:'browser',plannedTime:expect.any(String),taskName:'本次活动复查'});
});

it.each([af,hco])('插件和员工机共用原建单按钮，切换设备保留设置，敏感任务仍禁用 %s',async brand=>{
  await open(brand,'ANF_HCO_REVIEW');
  await screen.findByText('暂无已保存的工作流模板。');
  const button=screen.getByRole('button',{name:'创建任务'});
  expect(screen.queryByRole('button',{name:/插件/})).toBeNull();
  const browser=screen.getByRole('radio',{name:'浏览器插件'}) as HTMLInputElement;
  expect(browser.checked).toBe(true);
  fireEvent.click(screen.getByRole('radio',{name:'员工机'}));
  expect(browser.checked).toBe(false);
  const sensitive=screen.getByRole('checkbox',{name:/此任务包含敏感操作/});
  fireEvent.click(sensitive);
  expect(button.hasAttribute('disabled')).toBe(true);
  fireEvent.click(sensitive);
  fireEvent.click(button);
  await screen.findByRole('region',{name:'AF HCO 准备入口'});
  expect(preparation).toHaveBeenCalledWith(expect.objectContaining({device:'computer',taskName:'本次活动复查',plannedTime:null,notification:undefined}));
  expect(vi.mocked(coreRequest).mock.calls.every(([,options])=>!options?.method||options.method==='GET')).toBe(true);
});

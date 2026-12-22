// @vitest-environment-options {"url":"https://127.0.0.1:19443/"}
import {act,cleanup,render,screen,waitFor,within} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {csrfValue} from '../api/http.js';
import {ApplicationWorkbench} from './TaskLaunch';
import {rapidoBrand} from './rapidoPromotionApi';
import type {Application} from './catalog';

vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:vi.fn()}));
const request=vi.fn<typeof fetch>();
const app:Application={application_id:'p4-rapido-review',module_id:'P4',active:true,revision:1,
  actions:['view'],name:'常规促销',promotion_observation:true};
const checks=[
  ['活动启用','开启'],['生效周期','每天'],['每天限时','关闭'],['参与会员','全体会员'],['使用优惠券','开启'],
  ['使用积分','关闭'],['使用现金券','关闭'],['按商品原价计算','关闭'],['使用红包','关闭'],['使用余额','关闭'],
].map(([label,expected])=>({label,expected,actual:expected,matched:true}));
const report={
  source:'MERCHANT_READ_ONLY',captured_at:'2040-03-09T16:00:01.123Z',outcome:'UNKNOWN',rule_id:'123',
  name:'合成促销',starts_at:'2040-03-01 00:00:00',ends_at:'2040-03-09 23:59:59',coverage:'RAPIDO_BEANPOLE',
  kind:'AMOUNT_OFF',tiers:[{threshold:'100.00',value:'15.00'},{threshold:'200',value:'30'}],
  scope:'SELECTED',selected_count:3,unique_codes:3,rapido_titles:2,beanpole_titles:2,
  checks:[{...checks[0],actual:'关闭',matched:false},...checks.slice(1)],
};
const page=(change:Partial<Application>={},brand=rapidoBrand,module='P4')=>
  <MemoryRouter><ApplicationWorkbench brand={brand} module={module} apps={[{...app,...change}]}/></MemoryRouter>;
const reply=(patch:object={})=>request.mockResolvedValueOnce(Response.json({...report,...patch}));
beforeEach(()=>{
  vi.stubGlobal('fetch',request);
  vi.mocked(csrfValue).mockReturnValue('synthetic');
});
afterEach(()=>{cleanup();vi.resetAllMocks();vi.unstubAllGlobals();vi.useRealTimers();});

it('P4 原位置仅读本地快照，已结束以采集时刻为准，双品牌共用且不按名称拆分或判整场通过',async()=>{
  reply();
  render(page());
  await screen.findByRole('heading',{name:'实店只读 · 合成促销'});
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith('/api/p4/v1/rapido/promotion-observation',expect.objectContaining({
    method:'POST',mode:'same-origin',credentials:'same-origin',cache:'no-store',redirect:'error',body:'{}',
    headers:{'Content-Type':'application/json','X-CSRF-Token':'synthetic'},
  }));
  expect(document.querySelector('time')?.dateTime).toBe(report.captured_at);
  expect(screen.getByText(/采集时已结束/)).toBeTruthy();
  expect(screen.getByText(/无法据此判断活动期间是否开启/)).toBeTruthy();
  expect(screen.getByText(/满 100.00 元减 15.00 元，满 200 元减 30 元/)).toBeTruthy();
  expect(screen.getByText(/RAPIDO 与 BEANPOLE 共用活动。全部已选商品一起核对/)).toBeTruthy();
  expect(screen.getByText(/已选 3 件商品，唯一货号 3 个/)).toBeTruthy();
  expect(screen.getByText(/三方一致/)).toBeTruthy();
  expect(screen.getByText(/RAPIDO 的有 2 件.*BEANPOLE 的有 2 件.*不据此判定品牌或筛选货号/)).toBeTruthy();
  expect(screen.getByText(/排除项尚未单独核验/)).toBeTruthy();
  expect(screen.getByText('整场待核对')).toBeTruthy();
  expect(screen.getByText(/P3.*档期.*阶梯.*漏配/)).toBeTruthy();
  const table=screen.getByRole('table',{name:/10 项中 1 项需关注/});
  expect(within(table).getAllByRole('rowheader')).toHaveLength(10);
  expect(within(table).getByRole('row',{name:'活动启用 开启 关闭 需关注'})).toBeTruthy();
  expect(screen.queryByText(/通过|本地模拟|配置差异/)).toBeNull();
  expect(document.querySelector('button,form,a')).toBeNull();
});

it('全店满件折不误报零商品，十项一致也只作参考，未确认品牌不推断归属',async()=>{
  reply({scope:'ALL',selected_count:0,unique_codes:0,rapido_titles:0,beanpole_titles:0,coverage:'UNCONFIRMED',checks,
    kind:'QUANTITY_DISCOUNT',tiers:[{threshold:'2',value:'8.5'}],captured_at:'2040-03-09T15:59:58Z'});
  render(page());
  await screen.findByText('满 2 件打 8.5 折');
  expect(screen.getByText(/档期内/)).toBeTruthy();
  expect(screen.getByText(/全部商品，未指定货号/)).toBeTruthy();
  expect(screen.getByText(/品牌归属待核实/)).toBeTruthy();
  expect(screen.getByText('整场待核对')).toBeTruthy();
  expect(screen.queryByText(/0 件商品|共用活动|三方一致|已关闭|通过/)).toBeNull();
});

it.each([
  {active:false},{module_id:'P3'},{application_id:'p4-other'},{actions:['execute']},
  {promotion_observation:false},{promotion_observation:undefined},{promotion_simulation:true},
])('范围或权限不符时不加载快照 %o',change=>{
  render(page(change,rapidoBrand,change.module_id??'P4'));
  expect(screen.queryByRole('status')).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('切到其他品牌、未启用本机模式或非指定地址时不读，普通复查仍可创建任务',()=>{
  const ui=render(page({},'other'));
  expect(screen.queryByRole('status')).toBeNull();
  ui.rerender(page({promotion_observation:undefined,actions:['view','execute']}));
  expect(screen.getByRole('link',{name:/创建任务/}).getAttribute('href')).toContain('application_id=p4-rapido-review');
  vi.stubGlobal('location',{...location,hostname:'localhost'});
  ui.rerender(page());
  expect(screen.queryByRole('status')).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('有模拟授权时继续走原模拟流程，不读取实店快照',async()=>{
  request.mockResolvedValueOnce(Response.json({simulation:true,items:[]}));
  render(page({promotion_simulation:true,actions:['view','execute']}));
  await screen.findByText(/暂无已确认的促销活动/);
  expect(request.mock.calls.map(([path])=>path)).toEqual(['/api/p3/v1/brands/'+rapidoBrand+'/rapido-promotions']);
});

it('切换范围取消在途请求，迟到回包不展示，应用版本更新后拒绝时清空旧报告',async()=>{
  let resolve!:(value:Response)=>void;
  request.mockImplementationOnce(()=>new Promise<Response>(done=>{resolve=done;}));
  const ui=render(page());
  await waitFor(()=>expect(request).toHaveBeenCalledTimes(1));
  ui.rerender(page({},'other'));
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(async()=>resolve(Response.json(report)));
  expect(screen.queryByText(/合成促销/)).toBeNull();
  reply();
  ui.rerender(page());
  await screen.findByText(/合成促销/);
  request.mockResolvedValueOnce(Response.json(report,{status:403}));
  ui.rerender(page({revision:2}));
  expect(screen.queryByText(/合成促销/)).toBeNull();
  expect((await screen.findByRole('alert')).textContent).toContain('品牌权限');
  expect(screen.queryByRole('table')).toBeNull();
});

it('缺少登录校验信息时不发送请求',async()=>{
  vi.mocked(csrfValue).mockReturnValue('');
  render(page());
  await screen.findByText(/重新登录/);
  expect(request).not.toHaveBeenCalled();
});

it.each([401,503,202])('异常状态 %s 不展示活动或服务端原文',async status=>{
  request.mockResolvedValueOnce(Response.json({...report,message:'内部字段'},{status}));
  render(page());
  await screen.findByRole('alert');
  expect(screen.queryByText(/合成促销|内部字段|三方一致/)).toBeNull();
});

it('网络错误时不显示内部异常或伪造空结果',async()=>{
  request.mockRejectedValueOnce(new TypeError('internal'));
  render(page());
  await screen.findByText(/无法连接本地服务/);
  expect(screen.queryByText(/internal|0 件|整场待核对/)).toBeNull();
});

it('超时后取消读取，迟到报告不能覆盖失败提示',async()=>{
  const {default:RapidoObservation}=await import('./RapidoObservation');
  vi.useFakeTimers();
  let resolve!:(value:Response)=>void;
  request.mockImplementationOnce(()=>new Promise<Response>(done=>{resolve=done;}));
  render(<RapidoObservation/>);
  expect(screen.getByRole('status')).toBeTruthy();
  await act(async()=>{await vi.advanceTimersByTimeAsync(10000);});
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(async()=>resolve(Response.json(report)));
  expect(screen.getByRole('alert').textContent).toContain('超时');
  expect(screen.queryByText(/合成促销/)).toBeNull();
});

it.each([
  {source:'SIMULATION'},{simulation:true},{outcome:'PASS'},{outcome:'FAIL'},{rule_id:'0'},{name:' '},
  {coverage:undefined},{coverage:'OTHER'},{captured_at:'2040-02-30T12:00:00Z'},{captured_at:'2040-03-10 00:00:00'},
  {starts_at:'2040-02-31 12:00:00'},{ends_at:report.starts_at},{kind:'unknown'},{tiers:[]},
  {tiers:[{threshold:'100',value:0}]},{tiers:[{threshold:'100',value:'1e2'}]},{tiers:[{threshold:'100',value:'3.456'}]},
  {kind:'QUANTITY_DISCOUNT',tiers:[{threshold:'2',value:'11'}]},{scope:'ALL'},{selected_count:0},
  {unique_codes:2},{beanpole_titles:4},{rapido_titles:-1},{checks:checks.slice(1)},
  {checks:[checks[1],...checks.slice(1)]},{checks:[{...checks[0],matched:'true'},...checks.slice(1)]},
])('拒绝缺项、错误来源、不一致或非待核对结果 %#',async patch=>{
  reply(patch);
  render(page());
  expect((await screen.findByRole('alert')).textContent).toContain('报告不完整');
  expect(screen.queryByText(/合成促销|三方一致|整场待核对/)).toBeNull();
});

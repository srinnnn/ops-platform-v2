// @vitest-environment-options {"url":"https://127.0.0.1:19443/"}
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter,useLocation} from 'react-router-dom';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {csrfValue} from '../api/http.js';
import type {Application} from './catalog';
import {rapidoBrand} from './rapidoPromotionApi';
import {ApplicationWorkbench} from './TaskLaunch';

vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:vi.fn()}));
const request=vi.fn<typeof fetch>();
const p3:Application={module_id:'P3',application_id:'p3-rapido-promotion',active:true,actions:['view','execute'],
  name:'常规促销',revision:1,promotion_standard:'SAMPLE',promotion_live:true};
const p4:Application={...p3,module_id:'P4',application_id:'p4-rapido-review',actions:['view'],promotion_observation:true};
const first={rule_id:'31',name:'同名演练',kind:'QUANTITY_DISCOUNT',starts_at:'2040-03-01 00:00:00',
  ends_at:'2040-03-09 23:59:59',coverage:'RAPIDO_BEANPOLE'};
const second={...first,rule_id:'32',coverage:'UNCONFIRMED'};
const preview={...second,state:'PREVIEW',version:2,standard_sha256:'a'.repeat(64),confirmed_at:null,coverage:'RAPIDO',
  starts_at:'2040-03-01T00:00:00+08:00',ends_at:'2040-03-08T23:59:59+08:00',tiers:[{threshold:'2',value:'8.5'}],
  scope:'SELECTED',code_count:3,exclusion:'LIST',excluded_count:1};
const confirmed={...preview,state:'CONFIRMED',confirmed_at:'2040-02-24T10:00:00Z'};
const comparison={record:confirmed,differences:[{field:'结束时间',expected:'2040-03-08 23:59:59',actual:first.ends_at}],
  missing_codes:['0001'],extra_codes:['0010'],excluded_selected:['0010'],issues:['商家排除清单未单独核验。'],
  brand_check:'有商品超出应参加的品牌范围。',exclusion_check:'命中 1 个排除货号。'};
const evidence={rapido:1,beanpole:1,sport:1,unknown:0,verified:true};
const report={...second,mode:'SAMPLE',source:'SAMPLE_READ_ONLY',outcome:'UNKNOWN',coverage:'RAPIDO',
  captured_at:'2040-03-01T12:00:00.001Z',tiers:preview.tiers,scope:'SELECTED',selected_count:3,unique_codes:3,
  rapido_titles:3,beanpole_titles:0,comparison,brand_evidence:evidence,
  checks:[['活动启用','开启'],['生效周期','每天'],['每天限时','关闭'],['参与会员','全体会员'],['使用优惠券','开启'],
    ['使用积分','关闭'],['使用现金券','关闭'],['按商品原价计算','关闭'],['使用红包','关闭'],['使用余额','关闭'],
  ].map(([label,expected])=>({label,expected,actual:expected,matched:true}))};
const beforeConfirmation={...report,...first,comparison:null};
const p3Path='/api/p3/v1/rapido/standard/';
const p4Path='/api/p4/v1/rapido/';
const check=p4Path+'promotion-observation';
const reply=(data:unknown,status=200)=>request.mockResolvedValueOnce(Response.json(data,{status}));
const activities=(rows=[first,second],mode='SAMPLE')=>reply({mode,activities:rows});
const record=(r:object|null)=>reply({mode:'SAMPLE',record:r});
const locationFor=(module:string)=>'/workspace/workbench-'+module.toLowerCase()+'?brand_id='+rapidoBrand;
const selected='&rapido_activity=32';
function Address(){return <span data-testid="address">{useLocation().search}</span>;}
const page=(app:Application,query='',brand=rapidoBrand)=><MemoryRouter initialEntries={[locationFor(app.module_id)+query]}>
  <Address/><ApplicationWorkbench brand={brand} module={app.module_id} apps={[app]}/>
</MemoryRouter>;
const choose=(id:string)=>fireEvent.change(screen.getByRole('combobox',{name:'选择场次'}),{target:{value:id}});
const retry=()=>fireEvent.click(screen.getByRole('button',{name:'重新取数并复查'}));
const file=new File(['synthetic'],'测试.xlsx');
async function upload(){
  const input=await screen.findByLabelText(/标准文件（.xlsx）/);
  await waitFor(()=>expect((input as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(input,{target:{files:[file]}});
}
function delayed(){
  let finish!:(r:Response)=>void;
  request.mockImplementationOnce(()=>new Promise<Response>(done=>{finish=done;}));
  return (r:object)=>act(async()=>finish(Response.json(r)));
}
const calls=()=>request.mock.calls.map(([url,init])=>[url,new Headers(init?.headers).get('X-Rapido-Activity'),init?.body]);
beforeEach(()=>{
  vi.stubGlobal('fetch',request);
  vi.mocked(csrfValue).mockReturnValue('synthetic');
});
afterEach(()=>{cleanup();vi.resetAllMocks();vi.unstubAllGlobals();vi.useRealTimers();});

it('P3 多场同名按编号读取，按定稿预览及确认后携同场链接，切回原场清除文件和确认结果',async()=>{
  activities();record(null);record(null);record(preview);record(confirmed);record(null);
  render(page(p3));
  await screen.findByText(/本地模拟 · 仅供演练 · RAPIDO 与 BEANPOLE 共用/);
  expect(screen.getByTestId('address').textContent).toContain('rapido_activity=31');
  choose('32');
  await screen.findByText(/B6 填写/);
  expect(screen.getByTestId('address').textContent).toContain(selected);
  await upload();
  await screen.findByText('标准品牌范围 · 仅 RAPIDO');
  expect(screen.queryByText(/B6 填写|共用/)).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'模拟确认第 2 版复查标准'}));
  expect((await screen.findByRole('link',{name:/到复查工作台/})).getAttribute('href')).toBe(locationFor('P4')+selected);
  choose('31');
  await screen.findByText(/本地模拟 · 仅供演练 · RAPIDO 与 BEANPOLE 共用/);
  expect(screen.queryByText(/已确认第|仅 RAPIDO/)).toBeNull();
  expect(calls()).toEqual([
    [p3Path+'activities',null,'{}'],[p3Path+'current','31','{}'],[p3Path+'current','32','{}'],
    [p3Path+'preview','32',file],[p3Path+'confirm','32',JSON.stringify({version:2,standard_sha256:preview.standard_sha256})],
    [p3Path+'current','31','{}'],
  ]);
  expect(request.mock.calls[3][1]?.headers).toMatchObject({'Content-Type':'application/octet-stream'});
});

it('切场取消未完成的文件预览，其他场次的迟到回执不可确认',async()=>{
  activities();record(null);const finish=delayed();record(null);
  render(page(p3,selected));
  await upload();choose('31');
  await screen.findByText(/本地模拟 · 仅供演练 · RAPIDO 与 BEANPOLE 共用/);
  expect(request.mock.calls[2][1]?.signal?.aborted).toBe(true);
  await finish({mode:'SAMPLE',record:preview});
  expect(screen.queryByText(/待确认第|模拟确认第/)).toBeNull();
});

it('本场手工草稿在取消文件预览后保留，切换场次时清空',async()=>{
  activities();record(null);record(preview);record(null);
  render(page(p3,selected));
  const name=await screen.findByLabelText('活动名称');
  fireEvent.change(name,{target:{value:'手工草稿'}});
  await upload();
  fireEvent.click(await screen.findByText('取消预览'));
  expect((screen.getByLabelText('活动名称') as HTMLInputElement).value).toBe('手工草稿');
  choose('31');
  await screen.findByText(/本地模拟 · 仅供演练 · RAPIDO 与 BEANPOLE 共用/);
  expect((screen.getByLabelText('活动名称') as HTMLInputElement).value).toBe('');
});

it('P3 拒绝其他场次的当前版本，重读撤权后不再展示场次名',async()=>{
  activities();record({...confirmed,rule_id:'31'});reply({},403);
  render(page(p3,selected));
  await screen.findByRole('alert');
  expect(screen.queryByText(/已确认第/)).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'核对当前版本'}));
  await screen.findByText(/品牌权限/);
  expect(screen.queryByText(/同名演练/)).toBeNull();
});

it('P4 直达同场自动取数，按标准与商品品牌分别展示，重复取数和重开均取得本次结果',async()=>{
  activities();reply(report);reply({...report,captured_at:'2040-03-01T12:05:12Z',tiers:[{threshold:'3',value:'7'}],
    comparison:{...comparison,record:{...confirmed,version:3},missing_codes:[],extra_codes:[],excluded_selected:[]}});
  const ui=render(page(p4,selected));
  await screen.findByText(/发现差异，整场待核对/);
  expect(screen.getByText('应参加品牌 · 仅 RAPIDO')).toBeTruthy();
  expect(screen.getByText(/商品品牌筛选 · RAPIDO 1 件，BEANPOLE 1 件，.*SPORT 1 件/)).toBeTruthy();
  expect(screen.getByText(comparison.brand_check)).toBeTruthy();
  expect(screen.getByText(comparison.exclusion_check)).toBeTruthy();
  expect(screen.getByText('0001')).toBeTruthy();
  expect(screen.getAllByText('0010')).toHaveLength(2);
  expect(document.querySelector('time')?.dateTime).toBe(report.captured_at);
  retry();
  await screen.findByText('满 3 件打 7 折');
  expect(screen.queryByText(/第 2 版|0001|0010|通过/)).toBeNull();
  expect(document.querySelector('time')?.dateTime).toBe('2040-03-01T12:05:12Z');
  ui.unmount();
  activities([second]);reply(report);
  render(page(p4,selected));
  await screen.findByText(/发现差异，整场待核对/);
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(calls()).toEqual([[p4Path+'activities',null,'{}'],[check,'32','{}'],[check,'32','{}'],
    [p4Path+'activities',null,'{}'],[check,'32','{}']]);
  for(const [,init] of request.mock.calls)expect(init).toMatchObject({method:'POST',credentials:'same-origin',mode:'same-origin',
    cache:'no-store',redirect:'error',headers:{'Content-Type':'application/json','X-CSRF-Token':'synthetic'}});
});

it('仅更新本次核实场次的档期，不改标准、不重复取数，拒绝异场日期',async()=>{
  const ends_at='2040-03-12 23:00:00';
  activities();reply(report);reply({...report,ends_at,comparison:{...comparison,
    differences:[{...comparison.differences[0],actual:ends_at}]}});
  reply({...report,rule_id:'31',ends_at:'2040-03-18 23:00:00'});
  render(page(p4,selected));
  await screen.findByText(/发现差异，整场待核对/);
  retry();
  const selector=await screen.findByRole('option',{name:/编号 32.*2040-03-12/});
  expect(screen.getByRole('option',{name:/编号 31/}).textContent).toContain(first.ends_at);
  expect(screen.getByText('2040-03-08 23:59:59')).toBeTruthy();
  expect(screen.getByText(ends_at)).toBeTruthy();
  expect(request).toHaveBeenCalledTimes(3);
  retry();
  await screen.findByRole('alert');
  expect(selector.textContent).toContain(ends_at);
  expect(document.querySelector('time,table')).toBeNull();
});

it('取数期间版本更新只引导重查，其他冲突不误报新版或登录',async()=>{
  activities();reply(report);reply({error:{code:'STANDARD_CHANGED'}},409);
  reply({error:{code:'STANDARD_CONFLICT'}},409);
  reply({...report,comparison:{...comparison,record:{...confirmed,version:3}}});
  render(page(p4,selected));
  await screen.findByText(/发现差异，整场待核对/);
  retry();
  expect((await screen.findByRole('alert')).textContent).toContain('已确认新版标准');
  expect(screen.queryByText(/登录|演练服务/)).toBeNull();
  expect(document.querySelector('time,table')).toBeNull();
  retry();
  await screen.findByText(/请核对场次后重新取数/);
  expect(screen.queryByText(/登录|新版/)).toBeNull();
  retry();
  await screen.findByText(/第 3 版/);
});

it('连接中断清空旧结果，收到恢复通知后仅重新读取一次本场',async()=>{
  let notify!:(e:{data:string})=>void;
  vi.stubGlobal('BroadcastChannel',class {
    set onmessage(handler:typeof notify){notify=handler;}
    close(){}
  });
  activities([first,second],'LOCAL');
  reply({error:{code:'READER_DISCONNECTED'}},503);
  reply({...report,mode:'LOCAL',source:'MERCHANT_READ_ONLY'});
  render(page({...p4,promotion_standard:'LOCAL'},selected));
  await screen.findByText(/商家列表连接已中断/);
  expect(document.querySelector('time,table')).toBeNull();
  await act(async()=>notify({data:'ready'}));
  await screen.findByText(/发现差异，整场待核对/);
  expect(calls().slice(1)).toEqual([[check,'32','{}'],[check,'32','{}']]);
});

it('恢复消息先于断连响应到达，也只重新取数一次',async()=>{
  let notify!:(e:{data:string})=>void;
  vi.stubGlobal('BroadcastChannel',class {
    set onmessage(handler:typeof notify){notify=handler;}
    close(){}
  });
  activities([first,second],'LOCAL');
  let finish!:(response:Response)=>void;
  request.mockImplementationOnce(()=>new Promise<Response>(resolve=>{finish=resolve;}));
  reply({...report,mode:'LOCAL',source:'MERCHANT_READ_ONLY'});
  render(page({...p4,promotion_standard:'LOCAL'},selected));
  await waitFor(()=>expect(request).toHaveBeenCalledTimes(2));
  await act(async()=>{
    notify({data:'ready'});
    finish(Response.json({error:{code:'READER_DISCONNECTED'}},{status:503}));
  });
  await screen.findByText(/发现差异，整场待核对/);
  expect(request).toHaveBeenCalledTimes(3);
});

it('P4 切场取消旧请求，拒绝迟到结果，未识别商品品牌不当作已确认的适用范围',async()=>{
  activities();const finish=delayed();
  reply({...report,coverage:'UNCONFIRMED',comparison:null,brand_evidence:{...evidence,rapido:0,unknown:1,verified:false}});
  render(page(p4));
  await waitFor(()=>expect(request).toHaveBeenCalledTimes(2));
  choose('32');
  await screen.findByText('应参加品牌待核实。');
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await finish(beforeConfirmation);
  expect(screen.getByText(/商品品牌未全部核实/)).toBeTruthy();
  expect(screen.getByText(/未识别 1 件/)).toBeTruthy();
  expect(screen.queryByText(/共用|通过|已确认第/)).toBeNull();
});

it('P4 未读取品牌证据时仍展示可核实内容，失败后无旧报告，重试撤权清空场次',async()=>{
  activities([first,second],'LOCAL');
  reply({...beforeConfirmation,mode:'LOCAL',source:'MERCHANT_READ_ONLY',brand_evidence:null});
  reply({message:'服务端原文'},503);reply({},403);
  render(page({...p4,promotion_standard:'LOCAL'}));
  await screen.findByText(/缺少商品品牌筛选结果/);
  expect(screen.getByText('满 2 件打 8.5 折')).toBeTruthy();
  retry();
  await screen.findByText(/Ego.*商家常规促销列表页.*登录/);
  expect(document.querySelector('time,table')).toBeNull();
  expect(screen.queryByText(/服务端原文|整场待核对/)).toBeNull();
  retry();
  await screen.findByText(/品牌权限/);
  expect(screen.queryByText(/同名演练/)).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
});

it('重开有权限的实店满减场，保留不一致的实际档期，旧来源或已撤权的结果均不可见',async()=>{
  activities();reply(report);
  const ui=render(page(p4,selected));
  await screen.findByText(/发现差异，整场待核对/);
  const amount={...second,kind:'AMOUNT_OFF',coverage:'RAPIDO'};
  activities([amount],'LOCAL');
  reply({...report,...amount,mode:'LOCAL',source:'MERCHANT_READ_ONLY',comparison:null,
    ends_at:'2040-03-12 23:00:00',tiers:[{threshold:'300',value:'50'}]});
  ui.rerender(page({...p4,promotion_standard:'LOCAL'},selected));
  await screen.findByText('满 300 元减 50 元');
  expect(screen.getByText(/2040-03-12 23:00:00/)).toBeTruthy();
  expect(screen.queryByText(/模拟确认|0001|演练服务/)).toBeNull();
  ui.rerender(page({...p4,promotion_standard:'LOCAL',actions:[]},selected));
  expect(screen.queryByText(/同名演练|重新取数并复查/)).toBeNull();
  expect(document.querySelector('time,table')).toBeNull();
});

it('150 秒超时取消本次复查，迟到报告不能覆盖失败状态',async()=>{
  activities([second]);reply(report);const finish=delayed();
  render(page(p4,selected));
  await screen.findByText(/发现差异，整场待核对/);
  vi.useFakeTimers();
  retry();
  expect(document.querySelector('time,table')).toBeNull();
  await act(async()=>vi.advanceTimersByTimeAsync(149999));
  expect(screen.getByRole('status').textContent).toContain('正在读取');
  await act(async()=>vi.advanceTimersByTimeAsync(1));
  expect(request.mock.calls[2][1]?.signal?.aborted).toBe(true);
  await finish(report);
  expect(screen.getByRole('alert').textContent).toContain('本次取数超时');
  expect(document.querySelector('time,table')).toBeNull();
});

it.each(['&rapido_activity=','&rapido_activity=77',selected+selected])('无效地址 %s 不替用户选场，显式选择才读取',async query=>{
  activities();reply(report);
  render(page(p4,query));
  await screen.findByText(/链接中的场次无效/);
  expect(request).toHaveBeenCalledTimes(1);
  choose('32');
  await screen.findByText(/发现差异，整场待核对/);
  expect(calls()[1]).toEqual([check,'32','{}']);
});

it('无效独场链接不自动改选，允许显式打开，全部商品不显示已选零件或品牌识别数量',async()=>{
  activities([first]);reply({...beforeConfirmation,scope:'ALL',brand_evidence:null,
    selected_count:0,unique_codes:0,rapido_titles:0,beanpole_titles:0});
  render(page(p4,selected));
  await screen.findByText(/链接中的场次无效/);
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button',{name:/查看同名演练/}));
  await screen.findByText(/全部商品，未指定货号/);
  expect(screen.queryByText(/0 件商品|品牌筛选 ·|通过/)).toBeNull();
});

it.each([{mode:'LOCAL',activities:[first]},{mode:'SAMPLE',activities:[first,first]},
  {mode:'SAMPLE',activities:[{...first,rule_id:'03'}]},{mode:'SAMPLE',activities:[{...first,coverage:'OTHER'}]},
  {mode:'SAMPLE',activities:[{...first,ends_at:'2040-02-30 12:00:00'}]}])('场次列表缺证、重复或来源不对时停止，允许重新加载 %#',async bad=>{
  reply(bad);activities([first]);reply(beforeConfirmation);
  render(page(p4));
  await screen.findByRole('alert');
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button',{name:'重新读取场次'}));
  await screen.findByText('整场待核对');
});

it.each([{rule_id:'31'},{mode:'LOCAL'},{source:'MERCHANT_READ_ONLY'},{outcome:'PASS'},{coverage:'RAPIDO_BEANPOLE'},
  {brand_evidence:undefined},{brand_evidence:{...evidence,sport:0}},{brand_evidence:{...evidence,sport:0,unknown:1}},
  {comparison:{...comparison,record:{...confirmed,rule_id:'31'}}},{comparison:{...comparison,exclusion_check:''}},
  {comparison:{...comparison,brand_check:undefined}}])('拒绝活动、来源、品牌或核对信息异常的实时报告 %#',async patch=>{
  activities();reply({...report,...patch});
  render(page(p4,selected));
  await screen.findByRole('alert');
  expect(document.querySelector('time,table')).toBeNull();
  expect(screen.queryByText(/整场待核对|通过/)).toBeNull();
});

it.each([{...p3,actions:['view']},{...p3,promotion_standard:undefined},{...p3,promotion_simulation:true},
  {...p4,promotion_standard:undefined},{...p4,promotion_observation:false},{...p4,active:false},
  {...p4,actions:['execute']},{...p4,promotion_simulation:true}])('未获准查看或模式冲突不请求实时场次 %#',async app=>{
  render(page(app));
  await act(async()=>{});
  expect(request).not.toHaveBeenCalled();
  expect(screen.queryByRole('link',{name:/创建任务/})).toBeNull();
});

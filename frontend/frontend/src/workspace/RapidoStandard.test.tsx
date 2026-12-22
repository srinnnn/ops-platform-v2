// @vitest-environment-options {"url":"https://127.0.0.1:19443/"}
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {csrfValue} from '../api/http.js';
import {ApplicationWorkbench} from './TaskLaunch';
import {rapidoBrand,type PromotionBuffer} from './rapidoPromotionApi';
import type {Application} from './catalog';

vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:vi.fn()}));
const request=vi.fn<typeof fetch>();
const p3:Application={module_id:'P3',application_id:'p3-rapido-promotion',active:true,actions:['view','execute'],
  name:'常规促销',revision:1,promotion_standard:'SAMPLE'};
const p4:Application={...p3,module_id:'P4',application_id:'p4-rapido-review',actions:['view'],promotion_observation:true};
const preview={
  state:'PREVIEW',version:2,standard_sha256:'c'.repeat(64),confirmed_at:null,
  name:'合成样例',kind:'QUANTITY_DISCOUNT',starts_at:'2040-03-01T00:00:00+08:00',ends_at:'2040-03-09T23:59:58+08:00',
  tiers:[{threshold:'1',value:'8.5'},{threshold:'2',value:'8'}],scope:'SELECTED',code_count:2,exclusion:'LIST',excluded_count:1,
};
const confirmed={...preview,state:'CONFIRMED',confirmed_at:'2040-03-10T03:28:50.777123+00:00'};
const comparison={record:confirmed,differences:[{field:'结束时间',expected:'2040-03-09 23:59:58',actual:'2040-03-09 23:59:59'},
  {field:'第2档优惠',expected:'满2件打8折',actual:'未配置'}],
  missing_codes:['0012'],extra_codes:['TEST-X'],excluded_selected:['TEST-X'],
  issues:['采集时活动已结束且关闭，档期内启用状态待核实。','未单独核实排除情况。']};
const report={
  mode:'SAMPLE',source:'SAMPLE_READ_ONLY',outcome:'UNKNOWN',rule_id:'123',coverage:'RAPIDO_BEANPOLE',
  captured_at:'2040-03-09T16:00:00.777123+00:00',name:preview.name,kind:preview.kind,
  starts_at:'2040-03-01 00:00:00',ends_at:'2040-03-09 23:59:59',tiers:preview.tiers.slice(0,1),
  scope:'SELECTED',selected_count:2,unique_codes:2,rapido_titles:1,beanpole_titles:1,comparison,
  checks:[['活动启用','开启'],['生效周期','每天'],['每天限时','关闭'],['参与会员','全体会员'],['使用优惠券','开启'],
    ['使用积分','关闭'],['使用现金券','关闭'],['按商品原价计算','关闭'],['使用红包','关闭'],['使用余额','关闭'],
  ].map(([label,expected],i)=>({label,expected,actual:i?expected:'关闭',matched:i!==0})),
};

const page=(app:Application,brand=rapidoBrand,promotionBuffer?:PromotionBuffer)=><MemoryRouter>
  <ApplicationWorkbench brand={brand} module={app.module_id} apps={[app]} promotionBuffer={promotionBuffer}/>
</MemoryRouter>;
const root='/api/p3/v1/rapido/standard/';
const reply=(data:unknown,status=200)=>request.mockResolvedValueOnce(Response.json(data,{status}));
const record=(r:object|null,mode='SAMPLE')=>reply({mode,record:r});
const file=new File(['synthetic'],'标准.xlsx');
const choose=async (f=file)=>{
  const input=await screen.findByLabelText(/标准文件（.xlsx）/);
  await waitFor(()=>expect((input as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(input,{target:{files:[f]}});
};
const submit=async()=>fireEvent.click(await screen.findByRole('button',{name:'模拟确认第 2 版复查标准'}));
beforeEach(()=>{
  vi.stubGlobal('fetch',request);
  vi.mocked(csrfValue).mockReturnValue('synthetic');
});
afterEach(()=>{cleanup();vi.resetAllMocks();vi.unstubAllGlobals();});

it('原配置工作台预览文件，显式按版本和摘要确认，跳回复查工作台，重开读取当前版本',async()=>{
  record(null);record(preview);record(confirmed);record(confirmed);
  const ui=render(page(p3));
  await choose();
  await screen.findByText(/待确认第 2 版/);
  expect(screen.getByText(/满 1 件打 8.5 折，满 2 件打 8 折/)).toBeTruthy();
  expect(screen.getByText('指定 2 个货号，排除 1 个货号')).toBeTruthy();
  expect(screen.getByText(/确认标准包含以下固定设置/)).toBeTruthy();
  expect(screen.getByText(/全体会员参加，可用优惠券/)).toBeTruthy();
  expect(screen.getByText(/不使用积分、现金券、红包和余额/)).toBeTruthy();
  expect(screen.queryByText(/手工预览/)).toBeNull();
  expect(request.mock.calls.map(([url])=>url)).toEqual([root+'current',root+'preview']);
  expect(request.mock.calls[1][1]).toMatchObject({mode:'same-origin',method:'POST',body:file,
    headers:{'Content-Type':'application/octet-stream','X-CSRF-Token':'synthetic'}});
  await submit();
  expect((await screen.findByText(/到复查工作台查看自动比对/)).getAttribute('href')).toBe('/workspace/workbench-p4?brand_id='+rapidoBrand);
  expect(request.mock.calls[2][0]).toBe(root+'confirm');
  expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toEqual({version:2,standard_sha256:preview.standard_sha256});
  ui.unmount();
  render(page(p3));
  await screen.findByText(/已确认第 2 版/);
  expect(request.mock.calls[3][0]).toBe(root+'current');
  expect(screen.getByText(/手工预览草稿/)).toBeTruthy();
  expect(screen.queryByText(/并模拟配置/)).toBeNull();
});

it('手工预览不生成确认标准，取消文件或选择错误文件后不显示旧预览',async()=>{
  record(null);record(preview);record(preview);reply({error:{message:'第 8 行缺少开始时间。'}},422);
  render(page(p3));
  await choose();
  fireEvent.click(await screen.findByText('取消预览'));
  expect(screen.queryByText(/待确认第/)).toBeNull();
  expect(screen.getByText(/手工预览草稿/)).toBeTruthy();
  await choose();
  await screen.findByText(/待确认第/);
  await choose();
  expect((await screen.findByRole('alert')).textContent).toContain('第 8 行');
  expect(screen.queryByText(/待确认第/)).toBeNull();
  expect(request.mock.calls.every(([url])=>url!==root+'confirm')).toBe(true);
});

it('确认中断只查当前版本和摘要，不重发确认',async()=>{
  record(null);record(preview);
  request.mockRejectedValueOnce(new TypeError('internal'));
  record(confirmed);
  render(page(p3));
  await choose();await submit();
  await screen.findByText(/已确认第 2 版/);
  expect(request.mock.calls.map(([url])=>url)).toEqual(['current','preview','confirm','current'].map(s=>root+s));
});

it('查不到确认结果时只开放查证，核实后才允许下一次选择',async()=>{
  record(null);record(preview);reply({error:{message:'内部异常'}},503);record(null);record(confirmed);
  render(page(p3));
  await choose();await submit();
  await screen.findByText(/确认结果待核实/);
  expect(screen.queryByText(/内部异常|模拟确认第|已确认第/)).toBeNull();
  expect(document.querySelector('input[type=file]')).toBeNull();
  fireEvent.click(screen.getByText('核对当前版本'));
  await screen.findByText(/已确认第 2 版/);
  expect(request.mock.calls.filter(([url])=>url===root+'confirm')).toHaveLength(1);
});

it('确认回执中的摘要或活动不一致不能显示本次预览已确认',async()=>{
  record(null);record(preview);record({...confirmed,standard_sha256:'d'.repeat(64)});record(null);
  render(page(p3));
  await choose();await submit();
  await screen.findByText(/确认结果待核实/);
  expect(screen.queryByText(/已确认第/)).toBeNull();
});

it.each([401,403,409])('权限或版本变化 %s 时关闭确认并清除当前数据',async status=>{
  record({...confirmed,version:1});record(preview);reply({error:{message:'后端原文'}},status);
  render(page(p3));
  await choose();await submit();
  await screen.findByRole('alert');
  expect(screen.queryByText(/后端原文|已确认第|模拟确认第|合成样例/)).toBeNull();
  if(status===403){
    expect(screen.getByRole('alert').textContent).toContain('请检查品牌权限并核对当前版本');
    record(confirmed);
    fireEvent.click(screen.getByRole('button',{name:'核对当前版本'}));
    await screen.findByText(/已确认第 2 版/);
    expect(request.mock.calls.map(([url])=>url)).toEqual(['current','preview','confirm','current'].map(k=>root+k));
  }
});

it.each([401,403].flatMap(status=>Object.entries({'读取':1,'文件预览':2,'文件确认':3,'确认读回':4,'手工预览':2})
  .map(([step,calls])=>({status,step,calls}))))
  ('单场 $step 被拒 $status 后清空版本和草稿，手工重读不恢复旧输入或待确认记录',async({status,step,calls})=>{
    const buffer:PromotionBuffer={current:{revision:1,name:'原手工草稿',kind:'AMOUNT_OFF',
      start:'2040-03-01T00:00',end:'2040-03-09T23:59',tiers:'100 10',scope:'SELECTED',codes:'A123'}};
    if(step!=='读取')record({...confirmed,version:1});
    if(step==='文件确认'||step==='确认读回')record(preview);
    if(step==='确认读回')request.mockRejectedValueOnce(new TypeError());
    reply({},status);
    render(page(p3,rapidoBrand,buffer));
    if(step!=='读取'){
      await screen.findByText(/已确认第 1 版/);
      expect(screen.getByDisplayValue('原手工草稿')).toBeTruthy();
      if(step==='手工预览'){
        fireEvent.click(screen.getByText(/手工预览草稿/));
        fireEvent.click(screen.getByText('预览复查标准'));
      }else{
        await choose();
        if(step!=='文件预览')await submit();
      }
    }
    await screen.findByRole('alert');
    expect(buffer.current).toBeUndefined();
    expect(screen.queryAllByText(/合成样例|模拟确认第|手工预览草稿/)).toHaveLength(0);
    expect(document.querySelector('input[type=file]')).toBeNull();
    expect(request).toHaveBeenCalledTimes(calls);
    record(null);
    fireEvent.click(screen.getByText('核对当前版本'));
    expect((await screen.findByLabelText<HTMLInputElement>('活动名称')).value).toBe('');
    expect(screen.queryByDisplayValue('A123')).toBeNull();
    expect(request).toHaveBeenCalledTimes(calls+1);
    expect(request.mock.calls[calls][0]).toBe(root+'current');
  });

it('单场手工预览被拒后，迟到的文件预览不能重新打开确认',async()=>{
  record(null);
  let finish!:()=>void;
  request.mockImplementationOnce(()=>new Promise(resolve=>{
    finish=()=>resolve(Response.json({mode:'SAMPLE',record:preview}));
  }));
  reply({},403);
  render(page(p3,rapidoBrand,{current:{revision:1,name:'草稿',kind:'AMOUNT_OFF',
    start:'2040-03-01T00:00',end:'2040-03-09T23:59',tiers:'100 10',scope:'ALL',codes:''}}));
  await choose();
  fireEvent.click(screen.getByText(/手工预览草稿/));
  fireEvent.click(screen.getByText('预览复查标准'));
  await screen.findByText(/当前账号无法预览/);
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async()=>finish());
  expect(screen.queryByText(/待确认第|模拟确认第/)).toBeNull();
});

it('标准文件不接受非工作簿、空文件或超限文件',async()=>{
  record(null);
  render(page(p3));
  for(const f of [new File([],'空.xlsx'),new File(['x'],'未知.csv'),new File([new Uint8Array(2*1024*1024+1)],'过大.xlsx')]){
    await choose(f);
    await screen.findByText(/请选择不超过/);
  }
  expect(request).toHaveBeenCalledTimes(1);
});

it.each([{...p3,actions:['view']},{...p3,active:false},{...p3,promotion_simulation:true},
  {...p3,application_id:'other'},{...p4,promotion_observation:false},{...p4,actions:['execute']},
])('无权或模式冲突，禁止读取确认版本及其报告 %#',async app=>{
  render(page(app));
  await act(async()=>{});
  expect(request).not.toHaveBeenCalled();
});

it('本机标准拒绝模拟来源文件回执',async()=>{
  record(null,'LOCAL');record(preview);
  render(page({...p3,promotion_standard:'LOCAL'}));
  await choose();
  await screen.findByRole('alert');
  expect(screen.queryByText(/待确认第|模拟确认第/)).toBeNull();
});

it('P4 自动按同场确认版本展示档期和阶梯差异，等量替换和排除命中分开列明，不推断历史或整场通过',async()=>{
  reply(report);
  render(page(p4));
  await screen.findByText(/发现差异，整场待核对/);
  expect(screen.getByText(/本地模拟 · 仅供演练/)).toBeTruthy();
  expect(screen.getByText(/模拟确认标准 · 第 2 版/)).toBeTruthy();
  expect(screen.getByText('未配置')).toBeTruthy();
  expect(screen.getByText('0012')).toBeTruthy();
  expect(screen.getAllByText('TEST-X')).toHaveLength(2);
  expect(screen.getByText(/未单独核实排除/)).toBeTruthy();
  expect(screen.getByText(/档期内启用状态待核实/)).toBeTruthy();
  expect(screen.queryByText(/实店快照|通过|整场一致/)).toBeNull();
  expect(request.mock.calls.map(([url,init])=>[url,init?.body])).toEqual([['/api/p4/v1/rapido/promotion-observation','{}']]);
});

it('实店模式无标准时保持待核对，禁止误判真实配置',async()=>{
  reply({...report,mode:'LOCAL',source:'MERCHANT_READ_ONLY',comparison:null});
  render(page({...p4,promotion_standard:'LOCAL'}));
  await screen.findByText('整场待核对');
  expect(screen.getByText(/选择定稿文件/)).toBeTruthy();
  expect(screen.queryByText(/发现差异|已确认第|模拟/)).toBeNull();
});

it.each([
  {mode:'LOCAL'},{source:'MERCHANT_READ_ONLY'},{coverage:'UNCONFIRMED'},{comparison:undefined},
  {comparison:{...comparison,record:preview}},{comparison:{...comparison,record:{...confirmed,name:'其他活动'}}},
  {comparison:{...comparison,record:{...confirmed,confirmed_at:null}}},
  {comparison:{...comparison,record:{...confirmed,standard_sha256:'x'}}},
  {comparison:{...comparison,missing_codes:['A','A']}},{comparison:{...comparison,issues:null}},
  {comparison:{...comparison,missing_codes:[]}},{comparison:{...comparison,excluded_selected:['unknown']}},
])('拒绝来源、版本、清单或活动异常的报告 %#',async patch=>{
  reply({...report,...patch});
  render(page(p4));
  await screen.findByRole('alert');
  expect(screen.queryByText(/合成样例|发现差异|通过/)).toBeNull();
});

it('重复选择同版不再次确认或创建新版本',async()=>{
  record(confirmed);record(preview);
  render(page(p3));
  await choose();
  await screen.findByText(/无需再次确认/);
  expect(screen.queryByText(/待确认第|模拟确认第/)).toBeNull();
  expect(request.mock.calls.map(([url])=>url)).toEqual([root+'current',root+'preview']);
});

it('切走品牌后迟到的预览不能恢复，重开后只展示服务端确认版本',async()=>{
  let finish!:(r:Response)=>void;
  record(null);
  request.mockImplementationOnce(()=>new Promise<Response>(resolve=>{finish=resolve;}));
  const ui=render(page(p3));
  await choose();
  expect(screen.getByText(/核对标准文件/)).toBeTruthy();
  ui.rerender(page(p3,'other'));
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async()=>finish(Response.json({mode:'SAMPLE',record:preview})));
  record(confirmed);
  ui.rerender(page(p3));
  await screen.findByText(/已确认第 2 版/);
  expect(screen.queryByText(/待确认第|模拟确认第/)).toBeNull();
});

it('同一应用版本切换实店和样例，不能残留其他来源的报告',async()=>{
  reply(report);
  const ui=render(page(p4));
  await screen.findByText(/模拟确认标准/);
  reply({...report,mode:'LOCAL',source:'MERCHANT_READ_ONLY',comparison:null});
  ui.rerender(page({...p4,promotion_standard:'LOCAL'}));
  await screen.findByText(/选择定稿文件/);
  expect(screen.queryByText(/模拟确认标准|TEST-X/)).toBeNull();
});

it('确认标准有万件等量替换，清单不截断末行，保持可展开而不生成逐行节点',async()=>{
  const codes=(prefix:string)=>Array.from({length:12000},(_,i)=>prefix+i);
  reply({...report,selected_count:12000,unique_codes:12000,comparison:{...comparison,
    record:{...confirmed,code_count:12000},missing_codes:codes('A'),extra_codes:codes('B'),excluded_selected:['B11999']}});
  render(page(p4));
  const missing=await screen.findByText(/标准有，快照未选 · 12,000 个货号/);
  expect(missing.nextElementSibling?.textContent?.endsWith('A11999')).toBe(true);
  expect(screen.getByText(/快照已选，标准没有 · 12,000 个货号/).nextElementSibling?.textContent?.endsWith('B11999')).toBe(true);
  expect(document.querySelectorAll('.rp-comparison p').length).toBeLessThan(20);
});

const partial={
  ...report,selection_issue:'商品货号缺失或重复，暂时无法核对商品清单。',
  selected_count:null,unique_codes:null,rapido_titles:null,beanpole_titles:null,
  comparison:{...comparison,missing_codes:[],extra_codes:[],excluded_selected:[]},
};

it.each([true,false])('有无同场标准都保留已验档期、阶梯和开关，不显示缺证清单的数量和差异，确认版本 %s',async hasStandard=>{
  reply({...partial,mode:'LOCAL',source:'MERCHANT_READ_ONLY',comparison:hasStandard?partial.comparison:null});
  render(page({...p4,promotion_standard:'LOCAL'}));
  await screen.findByText(partial.selection_issue);
  expect(screen.getByText(/整场待核对/)).toBeTruthy();
  expect(screen.getByText(/2040-03-01 00:00:00 至 2040-03-09 23:59:59/)).toBeTruthy();
  expect(screen.getByText('满 1 件打 8.5 折')).toBeTruthy();
  expect(screen.getByText('使用优惠券')).toBeTruthy();
  expect(!!screen.queryByText('第2档优惠')).toBe(hasStandard);
  expect(screen.queryByText(/件商品|个货号|唯一货号|商品名称中|全部已选|三方一致|已选清单差异|TEST-X|0012/)).toBeNull();
});

it.each([
  {scope:'ALL'},{selection_issue:''},{selection_issue:'  '},{selection_issue:null},{selection_issue:3},
  {selected_count:0},{unique_codes:0},{rapido_titles:0},{beanpole_titles:0},
  {comparison:{...partial.comparison,missing_codes:['0012']}},
  {comparison:{...partial.comparison,extra_codes:['TEST-X']}},
  {comparison:{...partial.comparison,excluded_selected:['TEST-X']}},
])('清单缺证时拒绝矛盾的范围、计数、差异或无效原因 %#',async patch=>{
  reply({...partial,...patch});
  render(page(p4));
  await screen.findByRole('alert');
  expect(screen.queryByText(/合成样例|三方一致|待核对/)).toBeNull();
});

it('原只读报告不能通过带入清单异常绕开商品验证',async()=>{
  reply({...partial,mode:undefined,source:'MERCHANT_READ_ONLY',comparison:undefined});
  render(page({...p4,promotion_standard:undefined}));
  await screen.findByRole('alert');
  expect(screen.queryByText(/合成样例|三方一致|待核对/)).toBeNull();
});

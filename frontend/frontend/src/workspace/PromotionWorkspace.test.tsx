import React from 'react';
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {coreAll,coreRequest} from '../api/core';
import {csrfValue} from '../api/http.js';
import TaskLaunch, {ApplicationWorkbench, TaskLaunchModal} from './TaskLaunch';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';

vi.mock('../api/core', async original => ({...await original<typeof import('../api/core')>(), coreAll:vi.fn(), coreRequest:vi.fn()}));
vi.mock('../api/http.js', async original => ({...await original<typeof import('../api/http.js')>(), csrfValue:vi.fn()}));

const brand_id = 'b3fcfcc319ba669fae2a92780cc62601';
const application_id = 'p3-bape-promotion-config';
const actions = ['view','execute','file.upload','file.download'];
const app = {application_id,module_id:'P3',name:'优惠活动配置',actions,active:true,revision:1};
const entry = {brand_id,application_id,module_id:'P3',entry:'P3_PROMOTION_PREVIEW',reason:'AVAILABLE'};
const fetcher = vi.fn<typeof fetch>();
const base = {brand_id,application_id,kind:'COUPON',writes_performed:0};
const time = (day:string)=>({start:'2026-05-'+day+'T00:00:00+08:00',end:'2026-05-'+day+'T23:59:59+08:00'});
const coupon = {
  ...base,brand:'BAPE',shop:brand_id,source:'SUPPLIED_SNAPSHOT',observed_at:time('01').start,preview_sha256:'a'.repeat(64),
  name:'活动样例',status:'PREVIEW_READY',summary:{input_rows:1,issues:0},issues:[],
  rules:{distribution:'PRIVATE_QR',scope:'ALL_SKUS',unit:'AMOUNT',benefit:'REDUCTION',channel:'MINI_PROGRAM',
    replace_activity:'活动一',quantity:100,per_person:2,claim:time('01'),use:time('03'),tiers:[{threshold:'90.00',value:'20.00'}]},
  rows:[{plu:'0001',source_row:8,state:'ADDED'}],delta:{added:['0001'],removed:['0012'],unchanged:[]},previous_version:'v1',removed_source_rows:{'0012':6},
};
const menu = {title:'低至五折', image_ref:'五折图片', visible:true, link:'/pages/plp/plp?title=test&propIds=2-1'};
const sale = {
  ...coupon,kind:'SALE',rows:[{plu:'0001',source_row:8,zone:'五折',subcategory:'童装',state:'CHANGED',
    before_banners:['新品'],after_banners:['新品','五折'],current_price:'360.00',target_price:'158.00'}],
  navigation:[{zone:'五折',banner:'童装',state:'CHANGED',before:null,after:menu}],
};

function page(options:{pending?:boolean; employee?:string; actions?:string[]; loading?:boolean; brand?:string; application?:string; revision?:number}={}) {
  const brand = options.brand ?? brand_id;
  const id = options.application ?? application_id;
  const brands = [{brand_id:brand,name:id===application_id?'BAPE':'AAPE',status:'ACTIVE',revision:1,access_epoch:1,
    verification_status:options.pending?'PENDING' as const:'VERIFIED' as const}];
  return <MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+id]}>
    <TaskLaunch brand={brand} employee={options.employee ?? 'operator'} onClose={()=>{}}
      apps={options.loading?[]:[{...app,application_id:id,actions:options.actions ?? actions,revision:options.revision ?? 1}]}
      directory={{brands,accessSnapshot:{},loading:options.loading}}/>
  </MemoryRouter>;
}

async function upload(file=new File(['sample'],'春季.xlsx')) {
  fireEvent.change(await screen.findByLabelText(/上传原表/), {target:{files:[file]}});
}

beforeEach(()=>{
  vi.mocked(coreRequest).mockResolvedValue(entry);
  vi.mocked(csrfValue).mockReturnValue('synthetic');
  vi.stubGlobal('fetch',fetcher);
});
afterEach(()=>{
  cleanup();
  sessionStorage.clear();
  delete document.documentElement.dataset.bapeCouponReader;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('文件权限不足时从工作台列表就能看到原因',()=>{
  render(<MemoryRouter><ApplicationWorkbench brand={brand_id} module="P3"
    apps={[{...app,actions:['view','execute','file.upload']}]}/></MemoryRouter>);
  expect(screen.getByText('需上传和下载权限')).toBeTruthy();
  expect(screen.queryByRole('link',{name:'为优惠活动配置创建任务'})).toBeNull();
});

it('上传控件只显示一个按钮，下载操作在核对长表时保持可见',async()=>{
  const style=document.createElement('style');
  style.textContent=readFileSync(resolve(__dirname,'promotion-workspace.css'),'utf8');
  document.head.appendChild(style);
  try {
    fetcher.mockResolvedValueOnce(Response.json(coupon));
    render(page());
    const input=await screen.findByLabelText('上传原表');
    expect(getComputedStyle(input).opacity).toBe('0');
    expect(getComputedStyle(input.closest('label')!).position).toBe('relative');
    await upload();
    const download=await screen.findByText('下载待核对文件');
    expect(screen.getByText('原清单第 6 行')).toBeTruthy();
    expect(download.closest('footer')?.textContent).toContain('BAPE 普通券');
    expect(getComputedStyle(download.closest('footer')!).position).toBe('sticky');
    const mobile = Array.from(style.sheet!.cssRules).find(rule=>rule.type===CSSRule.MEDIA_RULE) as CSSMediaRule;
    expect(mobile.cssText).toContain('.promo-comparison');
    expect(mobile.cssText).not.toMatch(/min-width:\s*400px/);
  } finally { style.remove(); }
});

it('只用专属入口，预览显示领用时段与整款增减，下载绑定原文件和预览',async()=>{
  const create = vi.fn(()=> 'blob:synthetic');
  const click = vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{});
  const revoke = vi.fn();
  vi.stubGlobal('URL',class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
  const attachment = {...base,file_base64:'UEsDBA==',filename:'待核对.xlsx'};
  fetcher.mockResolvedValueOnce(Response.json(attachment)).mockResolvedValueOnce(Response.json(coupon))
    .mockResolvedValueOnce(Response.json(attachment));
  render(page());
  fireEvent.click(await screen.findByRole('button',{name:'下载模板'}));
  expect(await screen.findByText(/已发起模板下载/)).toBeTruthy();
  expect(screen.getByText(/仅核对表内资料/)).toBeTruthy();
  expect(screen.getAllByRole('radio')).toHaveLength(3);
  expect(screen.queryByText('任务名称')).toBeNull();
  expect(screen.queryByText('创建任务')).toBeNull();
  expect(screen.queryByText(/通过飞书/)).toBeNull();
  expect(coreAll).not.toHaveBeenCalled();
  await upload();
  expect(await screen.findByText('0001')).toBeTruthy();
  expect(screen.getByText('0012')).toBeTruthy();
  expect(screen.getByText(/领券.*05\/01.*使用.*05\/03/)).toBeTruthy();
  expect(screen.getByText('满 90.00 元 减 20.00 元')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'下载待核对文件'}));
  expect(await screen.findByText(/已发起待核对文件下载/)).toBeTruthy();
  expect(click).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenCalledTimes(2);
  await waitFor(()=>expect(revoke).toHaveBeenCalledTimes(2),{timeout:2500});
  for (const [path,opts] of fetcher.mock.calls) {
    expect(path).toBe('/api/p3/v1/brands/'+brand_id+'/'+application_id);
    expect(opts).toMatchObject({method:'POST',credentials:'same-origin',redirect:'error',cache:'no-store',
      headers:{'Content-Type':'application/json','X-CSRF-Token':'synthetic'}});
  }
  const payload = {kind:'COUPON',file_base64:btoa('sample')};
  expect(fetcher.mock.calls.map(([,opts])=>JSON.parse(String(opts?.body)))).toEqual([
    {operation:'template',kind:'COUPON'}, {...payload,operation:'preview'},
    {...payload,operation:'export',preview_sha256:coupon.preview_sha256},
  ]);
});

it('切换活动清除旧结果，阶梯券按件数列出多档折扣，专区分别显示新旧售价、标签和导航',async()=>{
  const ladder = {...coupon,kind:'LADDER',rules:{...coupon.rules,unit:'COUNT',channel:undefined,benefit:'DISCOUNT',
    tiers:[{threshold:2,value:'9.00'},{threshold:4,value:'8.50'}]}};
  fetcher.mockResolvedValueOnce(Response.json(ladder)).mockResolvedValueOnce(Response.json(sale));
  render(page());
  fireEvent.click(await screen.findByLabelText('阶梯券'));
  await upload();
  expect(await screen.findByText('满 2 件 打 9.00 折，满 4 件 打 8.50 折')).toBeTruthy();
  fireEvent.click(screen.getByLabelText('折扣专区'));
  expect(screen.queryByText('下载待核对文件')).toBeNull();
  expect(screen.queryByText('春季.xlsx')).toBeNull();
  await upload();
  expect(await screen.findByText(/360.00.*新品/)).toBeTruthy();
  expect(screen.getByText(/158.00.*新品、五折/)).toBeTruthy();
  expect(screen.getByText(/五折图片.*propIds=2-1/)).toBeTruthy();
});

it('错误行和范围不符的结果均不提供下载，重选空表或超限文件立即清除旧预览',async()=>{
  const blocked = {...sale,status:'NEEDS_INPUT',summary:{input_rows:1,issues:1},
    issues:[{source_row:8,plu:'0001',reason:'INVALID_TARGET_PRICE'}]};
  fetcher.mockResolvedValueOnce(Response.json(blocked)).mockResolvedValueOnce(Response.json(sale));
  render(page());
  fireEvent.click(await screen.findByLabelText('折扣专区'));
  await upload();
  expect(await screen.findByText(/第 8 行.*0001.*目标售价/)).toBeTruthy();
  expect(screen.queryByText('下载待核对文件')).toBeNull();
  await upload();
  expect(await screen.findByText('下载待核对文件')).toBeTruthy();
  await upload(new File([new Uint8Array(1_500_001)],'超限.xlsx'));
  expect(screen.getByText(/不超过 1.5 MB/)).toBeTruthy();
  expect(screen.queryByText('下载待核对文件')).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(2);
  for (const patch of [{brand_id:'other'},{writes_performed:1},{kind:'LADDER'},{issues:[{reason:'sale'}]},{rows:[]}]){
    fetcher.mockResolvedValueOnce(Response.json({...sale,...patch}));
    await upload();
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('下载待核对文件')).toBeNull();
  }
});

it('AAPE 使用独立的应用和品牌，交叉返回的工作台授权不可用',async()=>{
  const brand='test-aape',application='p3-aape-promotion-config';
  fetcher.mockResolvedValueOnce(Response.json({...coupon,brand:'AAPE',shop:brand,brand_id:brand,application_id:application}));
  const view=render(page({brand,application}));
  expect(await screen.findByText(/暂时无法核对应用状态/)).toBeTruthy();
  expect(screen.queryByText('下载模板')).toBeNull();
  vi.mocked(coreRequest).mockResolvedValue({...entry,brand_id:brand,application_id:application});
  view.rerender(page({brand,application}));
  await upload();
  expect(await screen.findByText('下载待核对文件')).toBeTruthy();
  expect(fetcher.mock.calls[0][0]).toBe('/api/p3/v1/brands/'+brand+'/'+application);
});

it('重核时隐藏预览，同权限恢复，换人、撤权、应用版本变化立即清除',async()=>{
  fetcher.mockImplementation(async()=>Response.json(coupon));
  const view=render(page());
  await upload();
  const download=await screen.findByText('下载待核对文件');
  view.rerender(page({loading:true}));
  expect(download.closest('[inert]')).toBeTruthy();
  view.rerender(page());
  expect(await screen.findByRole('button',{name:'下载待核对文件'})).toBe(download);
  view.rerender(page({revision:2}));
  expect(await screen.findByRole('button',{name:'下载模板'})).toBeTruthy();
  expect(screen.queryByText('下载待核对文件')).toBeNull();
  await upload();
  expect(await screen.findByText('下载待核对文件')).toBeTruthy();
  view.rerender(page({employee:'new'}));
  expect(await screen.findByRole('button',{name:'下载模板'})).toBeTruthy();
  expect(screen.queryByText('下载待核对文件')).toBeNull();
  view.rerender(page({pending:true}));
  expect(screen.getByText(/品牌与应用的对应关系未核实/)).toBeTruthy();
  expect(screen.queryByText('下载模板')).toBeNull();
  for (const missing of actions){
    view.rerender(page({actions:actions.filter(a=>a!==missing)}));
    expect(screen.queryByText('下载模板')).toBeNull();
    expect(screen.queryByText('创建任务')).toBeNull();
  }
});

it('服务器撤权后移除旧预览，换类后不处理迟到的下载',async()=>{
  let finish!:(response:Response)=>void;
  fetcher.mockResolvedValueOnce(Response.json(coupon)).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}))
    .mockResolvedValueOnce(Response.json(coupon)).mockResolvedValueOnce(new Response('',{status:403}));
  render(page());
  await upload();
  fireEvent.click(await screen.findByText('下载待核对文件'));
  await waitFor(()=>expect(fetcher).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByLabelText('阶梯券'));
  expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async()=>finish(Response.json({...base,file_base64:'UEsDBA==',filename:'待核对.xlsx'})));
  expect(screen.queryByText(/已发起待核对文件下载/)).toBeNull();
  fireEvent.click(screen.getByLabelText('普通券'));
  await upload();
  fireEvent.click(await screen.findByText('下载待核对文件'));
  expect(await screen.findByText(/请重新核对授权/)).toBeTruthy();
  expect(screen.queryByText('下载待核对文件')).toBeNull();
});

it('预览失效时要求重新计算，不能复用旧下载',async()=>{
  fetcher.mockResolvedValueOnce(Response.json(coupon)).mockResolvedValueOnce(new Response('',{status:409}))
    .mockResolvedValueOnce(Response.json(coupon));
  render(page());
  await upload();
  fireEvent.click(await screen.findByText('下载待核对文件'));
  expect(await screen.findByText(/本次资料和预览已不一致/)).toBeTruthy();
  expect(screen.queryByText('下载待核对文件')).toBeNull();
  fireEvent.click(screen.getByText('重新预览'));
  expect(await screen.findByText('下载待核对文件')).toBeTruthy();
  expect(JSON.parse(String(fetcher.mock.calls[2][1]?.body))).toEqual({operation:'preview',kind:'COUPON',file_base64:btoa('sample')});
});

it('读取中遇授权复核会中断，同人同权限恢复后自动重新预览',async()=>{
  let finish!:(response:Response)=>void;
  fetcher.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;})).mockResolvedValueOnce(Response.json(coupon));
  const view=render(page());
  await upload();
  await waitFor(()=>expect(fetcher).toHaveBeenCalledTimes(1));
  view.rerender(page({loading:true}));
  expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
  view.rerender(page());
  expect(await screen.findByRole('button',{name:'下载待核对文件'})).toBeTruthy();
  await act(async()=>finish(Response.json({...coupon,name:'旧预览'})));
  expect(screen.queryByText(/旧预览/)).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

function sendResult(id:string, report:unknown, override:MessageEventInit={}) {
  window.dispatchEvent(new MessageEvent('message',{origin:window.location.origin,source:window,
    data:{type:'OPS_BAPE_COUPON_RESULT',id,report},...override}));
}

function connect(collect:(message:unknown,target:unknown)=>Promise<unknown>) {
  document.documentElement.dataset.bapeCouponReader='1';
  return vi.spyOn(window,'postMessage').mockImplementation((message,target)=>{
    void collect(message,target).then(report=>sendResult(message.id,report));
  });
}

const task_id='b'.repeat(64);
const collecting={...base,task_id,phase:'collect',can_execute:false,environment:'readonly',steps:[],differences:[],message:'',status:'COLLECTING',revision:1,checked:0,total:1,codes:['0001'],preview:null};
const observed={state:'saved'};
const browserPreview={...coupon,source:'BROWSER_REPORT',checked_at:time('04').end};
const ready={...collecting,phase:'preview',status:'PREVIEW_READY',revision:2,checked:1,codes:[],preview:browserPreview};
const bodies=()=>fetcher.mock.calls.map(([,opts])=>JSON.parse(String(opts?.body)));

it('普通券按任务回传，页面重开仅凭任务号读回，核对文件绑定预览',async()=>{
  const collector=vi.fn().mockResolvedValue({...observed,extra:'unused',items:[{code:"0001",other:2}]});
  connect(collector);
  const click=vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{});
  const revoke=vi.fn();
  vi.stubGlobal('URL',class extends URL {static createObjectURL=()=> 'blob:synthetic'; static revokeObjectURL=revoke;});
  fetcher.mockResolvedValueOnce(Response.json(collecting)).mockResolvedValueOnce(Response.json(ready))
    .mockResolvedValueOnce(Response.json(ready))
    .mockResolvedValueOnce(Response.json({...base,filename:'待核对.xlsx',file_base64:'UEsDBA=='}));
  const view=render(page());
  expect(await screen.findByText(/资料核对时间可留空/)).toBeTruthy();
  await upload();
  expect(await screen.findByText(/商品信息来自插件回传.*05\/04/)).toBeTruthy();
  expect(collector).toHaveBeenCalledWith({type:'OPS_BAPE_COUPON_READ',id:expect.stringMatching(/^[a-f0-9]{32}$/),
    task_id,revision:1,kind:'COUPON'},window.location.origin);
  expect(sessionStorage.length).toBe(1);
  expect(sessionStorage.getItem(sessionStorage.key(0)!)).toBe(task_id);
  view.unmount();
  render(page());
  fireEvent.click(await screen.findByText('下载待核对文件'));
  await screen.findByText(/已发起待核对文件下载/);
  expect(click).toHaveBeenCalledOnce();
  await waitFor(()=>expect(revoke).toHaveBeenCalledOnce(),{timeout:2500});
  expect(collector).toHaveBeenCalledOnce();
  expect(bodies()).toEqual([
    {kind:'COUPON',operation:'prepare',file_base64:btoa('sample'),request_id:expect.stringMatching(/^[a-f0-9]{32}$/)},
    {kind:'COUPON',operation:'task',task_id},
    {kind:'COUPON',operation:'task',task_id},
    {kind:'COUPON',operation:'task_export',task_id,preview_sha256:coupon.preview_sha256},
  ]);
});

it('商家登录中断时保留进度，自动重读同一任务并继续，不上传登录状态',async()=>{
  let finish!:(value:unknown)=>void;
  const collector=vi.fn().mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;})).mockResolvedValueOnce(observed);
  connect(collector);
  fetcher.mockResolvedValueOnce(Response.json(collecting)).mockResolvedValueOnce(Response.json(collecting))
    .mockResolvedValueOnce(Response.json(ready));
  render(page());
  await upload();
  await screen.findByText(/已核对 0 \/ 1 款/);
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  await act(async()=>finish({state:'login'}));
  expect(screen.getByText(/登录后会自动继续/)).toBeTruthy();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('下载待核对文件')).toBeNull();
  await act(async()=>{await vi.advanceTimersByTimeAsync(9999);});
  expect(collector).toHaveBeenCalledTimes(1);
  await act(async()=>{await vi.advanceTimersByTimeAsync(1);});
  vi.useRealTimers();
  expect(collector).toHaveBeenCalledTimes(2);
  await screen.findByText('下载待核对文件');
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','task','task']);
});

it.each([409,503,'timeout'])('回传后无法读取原任务（%s）时，先查原任务，不重发回传',async failure=>{
  connect(vi.fn().mockResolvedValue(observed));
  fetcher.mockResolvedValueOnce(Response.json(collecting));
  if (typeof failure==='number') fetcher.mockResolvedValueOnce(new Response(null,{status:failure}));
  else fetcher.mockRejectedValueOnce(new DOMException('timeout','TimeoutError'));
  fetcher.mockResolvedValueOnce(Response.json(ready));
  render(page());
  await upload();
  fireEvent.click(await screen.findByText(/^(继续核对|核实原任务)$/));
  await screen.findByText('下载待核对文件');
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','task','task']);
});

it('准备服务未接通时提示原任务可重试，使用同一请求编号，进度停滞须先查原任务',async()=>{
  connect(vi.fn().mockResolvedValue(observed));
  fetcher.mockResolvedValueOnce(new Response(null,{status:503})).mockResolvedValueOnce(Response.json(collecting))
    .mockResolvedValueOnce(Response.json(collecting)).mockResolvedValueOnce(Response.json(ready));
  render(page());
  await upload();
  await screen.findByText(/核对服务暂未接通/);
  fireEvent.click(screen.getByText('重新预览'));
  await screen.findByText(/核对结果尚未确认/);
  expect(bodies()[1]).toEqual(bodies()[0]);
  fireEvent.click(screen.getByText('继续核对'));
  await screen.findByText('下载待核对文件');
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','prepare','task','task']);
});

it('错店、旧版非任务回传和员工撤权绝不回退到表内预览',async()=>{
  connect(vi.fn().mockResolvedValueOnce({state:'mismatch'})
    .mockResolvedValueOnce({state:'ready',items:[{code:'1',sale:1,warehouse:0}]}));
  fetcher.mockResolvedValueOnce(Response.json(collecting)).mockResolvedValueOnce(Response.json(collecting))
    .mockResolvedValueOnce(new Response(null,{status:403}));
  render(page());
  await upload();
  await screen.findByText(/当前店铺与 BAPE 不符/);
  fireEvent.click(screen.getByText('继续核对'));
  await screen.findByText(/商品读取中断/);
  fireEvent.click(screen.getByText('继续核对'));
  await screen.findByText(/请重新核对授权/);
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','task','task']);
  expect(screen.queryByText('下载待核对文件')).toBeNull();
  expect(sessionStorage.length).toBe(0);
});

it('换表后不回传迟到的插件结果，换员工不读回其他员工记录',async()=>{
  let finish!:(value:unknown)=>void;
  connect(vi.fn().mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;})));
  const issue={source_row:8,plu:'0001',reason:'PRODUCT_MISSING'};
  const blocked={...ready,task_id:'c'.repeat(64),status:'NEEDS_INPUT',preview:{...browserPreview,
    name:'另一活动',status:'NEEDS_INPUT',summary:{input_rows:1,issues:1},issues:[issue]}};
  fetcher.mockResolvedValueOnce(Response.json(collecting)).mockResolvedValueOnce(Response.json(blocked));
  const view=render(page());
  await upload();
  await screen.findByText(/已核对 0 \/ 1 款/);
  await upload(new File(['other'],'另一活动.xlsx'));
  await screen.findByText(/第 8 行.*0001.*未找到此商品/);
  await act(async()=>finish(observed));
  expect(screen.queryByText('下载待核对文件')).toBeNull();
  expect(bodies()[0].request_id).not.toBe(bodies()[1].request_id);
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','prepare']);
  view.rerender(page({employee:'new'}));
  await screen.findByRole('button',{name:'下载模板'});
  expect(screen.queryByText(/另一活动/)).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('插件接通时阶梯券也走自动核对，切换券种后不回传迟到结果',async()=>{
  let finish!:(value:unknown)=>void;
  const collector=vi.fn().mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  connect(collector);
  fetcher.mockResolvedValueOnce(Response.json(collecting)).mockResolvedValueOnce(Response.json({...ready,task_id:'d'.repeat(64),kind:'LADDER',preview:{...browserPreview,kind:'LADDER'}}));
  render(page());
  await upload();
  await screen.findByText(/已核对 0 \/ 1 款/);
  fireEvent.click(screen.getByLabelText('阶梯券'));
  await act(async()=>finish(observed));
  await upload();
  await screen.findByText('下载待核对文件');
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','prepare']);
  expect(bodies()[1].kind).toBe('LADDER');
  expect(collector).toHaveBeenCalledOnce();
});

it('只接收本窗口同源且编号匹配的一份插件回传，忽略旧批次',async()=>{
  const collector=vi.fn().mockImplementation(()=>new Promise(()=>{}));
  connect(collector);
  const next={...collecting,checked:1,revision:2,total:2,codes:['0002']};
  const complete={...ready,revision:3,checked:2,total:2,preview:{...browserPreview,
    summary:{input_rows:2,issues:0},rows:[...browserPreview.rows,{source_row:9,state:'ADDED',plu:'0002'}],
    delta:{...browserPreview.delta,added:['0001','0002']}}};
  fetcher.mockResolvedValueOnce(Response.json({...collecting,total:2})).mockResolvedValueOnce(Response.json(next))
    .mockResolvedValueOnce(Response.json(complete));
  render(page());
  await upload();
  await screen.findByText(/已核对 0 \/ 2 款/);
  const first=collector.mock.calls[0][0].id;
  await act(async()=>{
    sendResult(first,observed,{origin:'https://other.invalid'});
    sendResult(first,observed,{source:null});
    sendResult('wrong',observed);
    sendResult(first,observed,{data:{type:'OPS_BAPE_COUPON_READ',id:first,report:observed}});
  });
  expect(fetcher).toHaveBeenCalledOnce();
  await act(async()=>sendResult(first,observed));
  await screen.findByText(/已核对 1 \/ 2 款/);
  const second=collector.mock.calls[1][0];
  expect(second.id).not.toBe(first);
  expect(second.revision).toBe(2);
  await act(async()=>{
    sendResult(first,observed);
    sendResult(second.id,{...observed,items:[{code:'0002'}]});
    sendResult(second.id,observed);
  });
  await screen.findByText('下载待核对文件');
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','task','task']);
  expect(collector.mock.calls.map(([message])=>message.revision)).toEqual([1,2]);
});

it('插件超时撤销监听，继续时读取原任务，关闭窗口不处理迟到结果',async()=>{
  const collector=vi.fn().mockImplementation(()=>new Promise(()=>{}));
  connect(collector);
  const add=vi.spyOn(window,'addEventListener');
  const remove=vi.spyOn(window,'removeEventListener');
  let finish!:(response:Response)=>void;
  fetcher.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}))
    .mockResolvedValueOnce(Response.json(collecting));
  const view=render(page());
  await upload();
  await waitFor(()=>expect(fetcher).toHaveBeenCalledOnce());
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  await act(async()=>finish(Response.json(collecting)));
  await act(async()=>{await vi.advanceTimersByTimeAsync(119999);});
  expect(screen.queryByText(/插件读取超时/)).toBeNull();
  await act(async()=>{await vi.advanceTimersByTimeAsync(1);});
  vi.useRealTimers();
  expect(screen.getByText(/已核对 0 \/ 1 款。插件读取超时/)).toBeTruthy();
  fireEvent.click(screen.getByText('继续核对'));
  await waitFor(()=>expect(collector).toHaveBeenCalledTimes(2));
  view.unmount();
  for(const [,handler] of add.mock.calls.filter(([type])=>type==='message')) {
    expect(remove).toHaveBeenCalledWith('message',handler);
  }
  for(const [message] of collector.mock.calls) sendResult(message.id,observed);
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','task']);
});

it('权限复核时停止收取插件回传，复核后重读原任务并获取新的插件回传',async()=>{
  const collector=vi.fn().mockImplementationOnce(()=>new Promise(()=>{})).mockResolvedValueOnce(observed);
  connect(collector);
  fetcher.mockResolvedValueOnce(Response.json(collecting)).mockResolvedValueOnce(Response.json(collecting))
    .mockResolvedValueOnce(Response.json(ready));
  const view=render(page());
  await upload();
  await screen.findByText(/已核对 0 \/ 1 款/);
  view.rerender(page({loading:true}));
  await act(async()=>sendResult(collector.mock.calls[0][0].id,observed));
  expect(fetcher).toHaveBeenCalledOnce();
  view.rerender(page());
  await screen.findByText('下载待核对文件');
  expect(collector).toHaveBeenCalledTimes(2);
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','task','task']);
});

it('恢复时若切换到无插件环境，新上传的标准表替换先前任务',async()=>{
  const collector=vi.fn();
  connect(collector);
  fetcher.mockResolvedValueOnce(Response.json(ready)).mockResolvedValueOnce(Response.json(coupon));
  const view=render(page());
  await upload();
  await screen.findByText('下载待核对文件');
  view.unmount();
  delete document.documentElement.dataset.bapeCouponReader;
  render(page());
  await screen.findByText(/未连接插件.*仅核对表内资料/);
  expect(screen.queryByText('下载待核对文件')).toBeNull();
  await upload();
  await screen.findByText(/依据表内资料/);
  expect(sessionStorage.length).toBe(0);
  expect(collector).not.toHaveBeenCalled();
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','preview']);
});

const policy={audience:'ALL',stores:'ALL',payment:'ALL',stacking:false,cap:null};
const isolated={...ready,environment:'isolated',can_execute:true,preview:{...browserPreview,
  rules:{...browserPreview.rules,policy}},steps:[{name:'新建活动',status:'待执行'}]};
const running={...isolated,can_execute:false,phase:'running',revision:3};
const review={...running,phase:'review',revision:4,steps:[{name:'新建活动',status:'已受理',reference:'活动编号 2345'}]};
const passed={...review,phase:'passed',revision:5,message:'规则和商品核对一致。'};

it('普通券确认绑定版本和预览，连接超时后仅查询原任务，按回执完成独立复查',async()=>{
  const plugin=vi.fn().mockResolvedValue(observed);
  connect(plugin);
  fetcher.mockResolvedValueOnce(Response.json(isolated))
    .mockRejectedValueOnce(new DOMException('timeout','TimeoutError'))
    .mockResolvedValueOnce(Response.json(running)).mockResolvedValueOnce(Response.json(review))
    .mockResolvedValueOnce(Response.json(passed));
  render(page());
  await upload();
  const confirm=await screen.findByRole('button',{name:'确认执行'});
  expect(screen.getByText(/隔离测试 · 实店未修改/)).toBeTruthy();
  const planned=screen.getByLabelText('执行步骤');
  expect(screen.getByText('待执行')).toBeTruthy();
  expect(screen.getByText(/领券.*使用/).compareDocumentPosition(planned) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(planned.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText(/全部人群.*不可叠加/)).toBeTruthy();
  expect(plugin).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  expect(await screen.findByText(/复查通过.*规则和商品核对一致/)).toBeTruthy();
  const receipt=screen.getByText(/活动编号 2345/);
  expect(receipt.closest('details')?.open).toBe(false);
  expect(screen.getByText(/回执详情/).tagName).toBe('SUMMARY');
  expect(screen.getByLabelText('执行步骤').textContent).not.toContain('2345');
  expect(screen.queryByText('确认执行')).toBeNull();
  expect(screen.queryByText('下载待核对文件')).toBeNull();
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','confirm','task','task','task']);
  expect(bodies()[1]).toEqual({kind:'COUPON',operation:'confirm',task_id,revision:2,preview_sha256:coupon.preview_sha256});
  expect(plugin.mock.calls.map(([message])=>message.revision)).toEqual([3,4]);
});

it('确认期间暂停，权限复核后只读任务，不重复提交确认',async()=>{
  connect(vi.fn().mockResolvedValue(observed));
  let finish!:(value:Response)=>void;
  fetcher.mockResolvedValueOnce(Response.json(isolated)).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}))
    .mockResolvedValueOnce(Response.json(running)).mockResolvedValueOnce(Response.json(review))
    .mockResolvedValueOnce(Response.json(passed));
  const view=render(page());
  await upload();
  fireEvent.click(await screen.findByText('确认执行'));
  await waitFor(()=>expect(fetcher).toHaveBeenCalledTimes(2));
  view.rerender(page({loading:true}));
  expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true);
  view.rerender(page());
  await screen.findByText(/复查通过.*规则和商品核对一致/);
  await act(async()=>finish(Response.json(running)));
  expect(screen.queryByText('确认执行')).toBeNull();
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','confirm','task','task','task']);
});

it('提交结果未知先查原任务，暂停等待核实；部分失败保留差异且不标为通过',async()=>{
  const plugin=vi.fn().mockResolvedValueOnce({state:'unknown'}).mockResolvedValue(observed);
  connect(plugin);
  const uncertain={...review,phase:'uncertain',message:'请先核实原活动。'};
  fetcher.mockResolvedValueOnce(Response.json(isolated)).mockResolvedValueOnce(Response.json(running))
    .mockResolvedValueOnce(Response.json(uncertain)).mockResolvedValueOnce(Response.json(uncertain))
    .mockResolvedValueOnce(Response.json({...review,revision:5}))
    .mockResolvedValueOnce(Response.json({...passed,revision:6,phase:'differences',message:'请检查活动范围。',differences:['未找到商品 0001']}));
  render(page());
  await upload();
  fireEvent.click(await screen.findByText('确认执行'));
  await screen.findByText(/结果待确认.*核实原活动/);
  expect(plugin).toHaveBeenCalledOnce();
  expect(screen.queryByText('确认执行')).toBeNull();
  const replacement=screen.getByLabelText('重新上传原表') as HTMLInputElement;
  expect(replacement.disabled).toBe(true);
  await upload(new File(['duplicate'],'重复上传.xlsx'));
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','confirm','task']);
  const check=screen.getByText('核实原任务');
  expect(check.classList.contains('promo-verify')).toBe(true);
  fireEvent.click(check);
  expect(await screen.findByText('未找到商品 0001')).toBeTruthy();
  expect(replacement.disabled).toBe(false);
  expect(screen.getByText(/复查有差异/)).toBeTruthy();
  expect(screen.queryByText(/复查通过/)).toBeNull();
  expect(plugin.mock.calls.map(([message])=>message.revision)).toEqual([3,4,5]);
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','confirm','task','task','task','task']);
});

it('历史记录按当前券种读取，重开只读任务时禁止执行，保留待核对文件',async()=>{
  const plugin=vi.fn();
  connect(plugin);
  const entry={task_id,kind:'COUPON',updated_at:time('03').start,name:'春季换款',phase:'preview',revision:2,checked:1,total:1};
  fetcher.mockResolvedValueOnce(Response.json({...base,items:[entry]})).mockResolvedValueOnce(Response.json({
    ...ready,can_execute:true,steps:isolated.steps,preview:{...browserPreview,removed_source_rows:undefined},
  }));
  render(page());
  fireEvent.click(await screen.findByText('查看任务记录'));
  expect(await screen.findByText(/05\/03.*更新/)).toBeTruthy();
  fireEvent.click(await screen.findByRole('button',{name:/春季换款/}));
  await screen.findByText('下载待核对文件');
  expect(screen.getByText('原活动清单')).toBeTruthy();
  expect(screen.getByText(/商城只读/)).toBeTruthy();
  expect(screen.queryByText('确认执行')).toBeNull();
  expect(screen.queryByLabelText('执行步骤')).toBeNull();
  expect(bodies()).toEqual([{kind:'COUPON',operation:'history'},{kind:'COUPON',operation:'task',task_id}]);
  expect(plugin).not.toHaveBeenCalled();
});

it('跨券种的历史记录和与当前任务不符的预览不得显示',async()=>{
  connect(vi.fn());
  const entry={task_id,kind:'LADDER',name:'旧活动',phase:'preview',revision:2,checked:1,total:1};
  fetcher.mockResolvedValueOnce(Response.json({...base,items:[entry]}))
    .mockResolvedValueOnce(Response.json({...isolated,preview:{...browserPreview,shop:'other'}}));
  render(page());
  fireEvent.click(await screen.findByText('查看任务记录'));
  await screen.findByText(/核对记录不完整/);
  expect(screen.queryByText(/旧活动/)).toBeNull();
  await upload();
  await screen.findByText(/无法核实预览结果/);
  expect(screen.queryByText('确认执行')).toBeNull();
  expect(screen.queryByText(/活动样例/)).toBeNull();
});

it('仅服务明确未开通时提供表内预览，不误报商城核对',async()=>{
  const plugin=vi.fn();
  connect(plugin);
  fetcher.mockResolvedValueOnce(Response.json({error:{code:'COLLECTION_NOT_CONNECTED'}},{status:503}))
    .mockResolvedValueOnce(Response.json(coupon));
  render(page());
  await upload();
  await screen.findByText(/自动核对服务未接通/);
  fireEvent.click(screen.getByText('重新预览'));
  await screen.findByText(/依据表内资料/);
  expect(screen.queryByText('确认执行')).toBeNull();
  expect(plugin).not.toHaveBeenCalled();
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','preview']);
});

it('插件启用时 AAPE 仍仅表内核对，不调用 BAPE 任务',async()=>{
  const plugin=vi.fn();
  connect(plugin);
  const brand='a'.repeat(32), application='p3-aape-promotion-config';
  vi.mocked(coreRequest).mockResolvedValue({...entry,brand_id:brand,application_id:application});
  fetcher.mockResolvedValueOnce(Response.json({...coupon,brand_id:brand,application_id:application,brand:'AAPE',shop:brand}));
  render(page({brand,application}));
  await upload();
  await screen.findByText(/依据表内资料/);
  expect(screen.queryByText('确认执行')).toBeNull();
  expect(screen.queryByText('查看任务记录')).toBeNull();
  expect(plugin).not.toHaveBeenCalled();
  expect(bodies().map(x=>x.operation)).toEqual(['preview']);
});

const zone={...isolated,kind:'SALE',preview:{...sale,source:'BROWSER_REPORT',checked_at:time('04').end,preview_sha256:'e'.repeat(64)}};
const missing={...zone,status:'NEEDS_INPUT',pending_attributes:['童装'],steps:[{name:'创建标签',status:'待执行'}],preview:{
  ...zone.preview,status:'NEEDS_INPUT',issues:[{reason:'BANNER_VALUE_MISSING',banner:'童装'}],summary:{input_rows:1,issues:1},
  rows:[{...sale.rows[0],state:'BLOCKED',after_banners:null}],
  navigation:[{...sale.navigation[0],state:'BLOCKED',after:{...menu,link:null}}],
}};

it('专区仅缺标签时只确认创建标签，刷新读取真实编号后需二次确认，旧预览不得下载',async()=>{
  const plugin=vi.fn().mockResolvedValue(observed);
  connect(plugin);
  fetcher.mockResolvedValueOnce(Response.json(missing))
    .mockResolvedValueOnce(Response.json({...missing,phase:'running',revision:3,can_execute:false}))
    .mockResolvedValueOnce(Response.json({...collecting,kind:'SALE',revision:4,environment:'isolated'}))
    .mockResolvedValueOnce(Response.json({...zone,revision:5,preview:{...zone.preview,preview_sha256:'f'.repeat(64)}}));
  render(page());
  fireEvent.click(await screen.findByLabelText('折扣专区'));
  await upload();
  const confirm=await screen.findByText('确认创建标签');
  expect(screen.getByText(/待创建标签.*童装/)).toBeTruthy();
  expect(screen.queryByText('确认执行')).toBeNull();
  expect(screen.queryByText('下载待核对文件')).toBeNull();
  fireEvent.click(confirm);
  await screen.findByText('确认执行');
  expect(screen.getByText(/propIds=2-1/)).toBeTruthy();
  expect(screen.getByText('下载待核对文件')).toBeTruthy();
  expect(screen.queryByText('确认创建标签')).toBeNull();
  expect(plugin.mock.calls.map(([message])=>[message.kind,message.revision])).toEqual([['SALE',3],['SALE',4]]);
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','confirm','task','task']);
  expect(bodies()[1]).toEqual({kind:'SALE',operation:'confirm',task_id,revision:2,preview_sha256:'e'.repeat(64)});
});

it('同时有旧导航错误时不允许创建标签或确认执行',async()=>{
  connect(vi.fn());
  fetcher.mockResolvedValueOnce(Response.json({...missing,preview:{...missing.preview,
    issues:[...missing.preview.issues,{reason:'NAVIGATION_LINK_UNKNOWN'}],summary:{input_rows:1,issues:2}}}));
  render(page());
  fireEvent.click(await screen.findByLabelText('折扣专区'));
  await upload();
  await screen.findByText(/无法识别原导航/);
  expect(screen.queryByText('确认创建标签')).toBeNull();
  expect(screen.queryByText('确认执行')).toBeNull();
  expect(screen.queryByText('下载待核对文件')).toBeNull();
});

it('阶梯券按任务编号驱动多档配置与复查，不向插件传表格和原始商品',async()=>{
  const plugin=vi.fn().mockResolvedValue(observed);
  connect(plugin);
  const ladder={...browserPreview,kind:'LADDER',rules:{...browserPreview.rules,unit:'COUNT',
    channel:undefined,benefit:'DISCOUNT',tiers:[{threshold:2,value:'9.00'},{threshold:4,value:'8.50'}]}};
  fetcher.mockResolvedValueOnce(Response.json({...collecting,kind:'LADDER',environment:'isolated'}));
  for (const item of [isolated,running,review,passed])
    fetcher.mockResolvedValueOnce(Response.json({...item,kind:'LADDER',revision:item.revision,preview:ladder}));
  render(page());
  fireEvent.click(await screen.findByLabelText('阶梯券'));
  await upload();
  await screen.findByText(/满 2 件 打 9.00 折.*满 4 件 打 8.50 折/);
  fireEvent.click(screen.getByText('确认执行'));
  expect(await screen.findByText(/复查通过/)).toBeTruthy();
  expect(plugin.mock.calls.map(([message])=>message)).toEqual([1,3,4].map(revision=>({
    type:'OPS_BAPE_COUPON_READ',kind:'LADDER',revision,id:expect.stringMatching(/^[a-f0-9]{32}$/),task_id,
  })));
});

it('执行遇登录中断后先读取原任务，按服务端待核实版本续接，不再提交确认',async()=>{
  const plugin=vi.fn().mockResolvedValueOnce({state:'login'}).mockResolvedValue(observed);
  connect(plugin);
  fetcher.mockResolvedValueOnce(Response.json(isolated)).mockResolvedValueOnce(Response.json(running))
    .mockResolvedValueOnce(Response.json({...running,phase:'uncertain',revision:5}))
    .mockResolvedValueOnce(Response.json({...review,revision:7})).mockResolvedValueOnce(Response.json({...passed,revision:9}));
  render(page());
  await upload();
  const confirm=await screen.findByText('确认执行');
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  await act(async()=>{fireEvent.click(confirm);await vi.advanceTimersByTimeAsync(1);});
  expect(screen.getByText(/登录后会自动继续/)).toBeTruthy();
  await act(async()=>{await vi.advanceTimersByTimeAsync(10000);});
  vi.useRealTimers();
  await screen.findByText(/复查通过.*规则和商品核对一致/);
  expect(plugin.mock.calls.map(([message])=>message.revision)).toEqual([3,5,7]);
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','confirm','task','task','task']);
});

it.each([
  {...passed,differences:['原表不一致']},
  {...passed,environment:'readonly'},
  {...passed,preview:{...browserPreview,preview_sha256:'1'.repeat(64)}},
])('无效执行回执不得显示通过或再次确认 %#',async receipt=>{
  connect(vi.fn().mockResolvedValue(observed));
  fetcher.mockResolvedValueOnce(Response.json(isolated)).mockResolvedValueOnce(Response.json(running))
    .mockResolvedValueOnce(Response.json(receipt));
  render(page());
  await upload();
  fireEvent.click(await screen.findByText('确认执行'));
  await screen.findByText('核实原任务');
  expect((screen.getByLabelText('重新上传原表') as HTMLInputElement).disabled).toBe(true);
  expect(screen.queryByText(/复查通过/)).toBeNull();
  expect(screen.queryByText('确认执行')).toBeNull();
  expect(bodies().map(x=>x.operation)).toEqual(['prepare','confirm','task']);
});

it.each([
  ['BAPE',application_id,'仅隔离测试支持执行，真实店铺不受影响'],
  ['AAPE','p3-aape-promotion-config','当前仅支持表内预览和下载待核对文件'],
])('原弹窗按 %s 的开通范围说明执行边界', (brand,id,description)=>{
  const proto=HTMLDialogElement.prototype;
  const show=Object.getOwnPropertyDescriptor(proto,'showModal');
  const close=Object.getOwnPropertyDescriptor(proto,'close');
  try {
    Object.defineProperties(proto,{
      showModal:{configurable:true,value(this:HTMLDialogElement){this.open=true;}},
      close:{configurable:true,value(this:HTMLDialogElement){this.open=false;}},
    });
    const view=render(<MemoryRouter initialEntries={['/workspace/create?module=P3&application_id='+id]}>
      <TaskLaunchModal brand={brand} brands={[]} apps={[]} loading onClose={()=>{}}/>
    </MemoryRouter>);
    expect(screen.getByRole('dialog',{description:new RegExp(description)})).toBeTruthy();
    view.unmount();
  } finally {
    if (show) Object.defineProperty(proto,'showModal',show);
    else Reflect.deleteProperty(proto,'showModal');
    if (close) Object.defineProperty(proto,'close',close);
    else Reflect.deleteProperty(proto,'close');
  }
});

it('专区预览先列范围与新旧值，复查有差异时区分确认值和实际结果，长编号仅显示在回执详情',async()=>{
  const plugin=vi.fn().mockResolvedValue(observed);
  connect(plugin);
  const receipt='批次'+'9'.repeat(85);
  const mismatch='商品 '+'0'.repeat(60)+' 的销售价与确认值不一致';
  fetcher.mockResolvedValueOnce(Response.json(zone))
    .mockResolvedValueOnce(Response.json({...zone,phase:'running',revision:3,can_execute:false}))
    .mockResolvedValueOnce(Response.json({...zone,phase:'differences',revision:5,can_execute:false,
      steps:[{name:'导入目标售价',status:'已执行',reference:receipt},{name:'独立复查',status:'存在差异'}],
      message:'请核对售价。',differences:[mismatch]}));
  render(page());
  fireEvent.click(await screen.findByLabelText('折扣专区'));
  await upload();
  const planned=await screen.findByLabelText('执行步骤');
  expect(screen.getByText(/拟调整售价/).compareDocumentPosition(planned) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText(/158.00.*新品、五折/).getAttribute('data-label')).toBe('拟调整为');
  fireEvent.click(screen.getByText('确认执行'));
  await screen.findByText(/复查有差异/);
  expect(screen.getByLabelText('待核对差异').textContent).toBe(mismatch);
  expect(screen.getByText(receipt).closest('details')?.open).toBe(false);
  expect(screen.getByLabelText('执行步骤').textContent).not.toContain(receipt);
  expect(screen.queryByText(/复查通过|拟调整/)).toBeNull();
  expect(screen.getByText(/已确认范围/)).toBeTruthy();
  expect(screen.getByText(/158.00.*新品、五折/).getAttribute('data-label')).toBe('确认值');
  expect(screen.getAllByRole('columnheader',{name:'调整前'})).toHaveLength(2);
});

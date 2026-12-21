import React from 'react';
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {coreAll,coreRequest} from '../api/core';
import {csrfValue} from '../api/http.js';
import TaskLaunch, {ApplicationWorkbench} from './TaskLaunch';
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
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.resetAllMocks();});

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

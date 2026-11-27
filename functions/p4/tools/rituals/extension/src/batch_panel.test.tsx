// @vitest-environment jsdom
import React,{act} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {BatchPanel,ResultCards,type BatchStandard,type BatchRun} from './batch_panel';

const calls=vi.hoisted(()=>({native:vi.fn(),captureBoth:vi.fn()}));
vi.mock('./protocol',async importOriginal=>({...await importOriginal<typeof import('./protocol')>(),...calls}));
let root:Root;
const standard:BatchStandard={standard_id:'std',content_hash:'a'.repeat(64),rows:[{code:'1122506',name:'Gift',specification:'small',price_minor:29000,
  currency:'CNY',price_field:'base_sale_price',channels:['mini_program','wechat_shop'],source_regions:[],confirmation_note:'checked'}]};
function button(text:string){const b=[...document.querySelectorAll('button')].find(b=>b.textContent?.includes(text));if(!b)throw new Error('missing '+text);return b;}
async function click(text:string){await act(async()=>{button(text).click();});}
beforeEach(()=>{
  (globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
  document.body.innerHTML='<div id="root"></div>';root=createRoot(document.getElementById('root')!);
  calls.native.mockReset();calls.captureBoth.mockReset();calls.captureBoth.mockResolvedValue([]);
  calls.native.mockImplementation(async(op:string)=>{
    if(op==='inspect_batch')return {run_id:'run',standard_id:'std',result:{status:'INCOMPLETE',total:1,counts:{PASS:0,FAIL:0,INCOMPLETE:1},
      rows:[{code:'1122506',name:'Gift',price_minor:29000,status:'INCOMPLETE',channels:{wechat_shop:{status:'INCOMPLETE',complete:false,
        reasons:['CATALOGUE_INCOMPLETE'],shop_id:'shop',shop_name:'Rituals',collection_errors:['network unavailable'],matches:[]}}}]}};
    if(op==='export_batch')return {files:{html:{path:'C:/audit/report.html'},csv:{path:'C:/audit/report.csv'},json:{path:'C:/audit/report.json'}}};
    return {persisted:true};
  });
});
afterEach(async()=>{await act(async()=>root.unmount());});
describe('whole batch UI',()=>{
  it('shows real channel progress and waits for the native receipt before marking results saved',async()=>{
    let finish:(value:unknown[])=>void=()=>{};
    let report:(value:unknown)=>void=()=>{};
    let save:(value:unknown)=>void=()=>{};
    calls.captureBoth.mockImplementation((_codes,callback)=>{report=callback;return new Promise(resolve=>{finish=resolve;});});
    const implementation=calls.native.getMockImplementation()!;
    calls.native.mockImplementation((op:string,...args:unknown[])=>op==='inspect_batch'?new Promise(resolve=>{save=resolve;}):implementation(op,...args));
    await act(async()=>root.render(<BatchPanel standard={standard} onRestore={async()=>{}}/>));
    await click('读取双渠道并核验');
    await act(async()=>report({channel:'wechat_shop',phase:'details',completed:7,total:21,unit:'product'}));
    expect(document.body.textContent).toContain('7 / 21 件商品');
    expect(document.querySelector<HTMLProgressElement>('progress[aria-label="微信小店当前阶段进度"]')?.value).toBe(7);
    expect(button('正在处理').disabled).toBe(true);
    await act(async()=>finish([{channel:'wechat_shop',complete:false,errors:['network unavailable'],items:[]}]));
    expect(document.body.textContent).toContain('比价并保存审计');
    expect(document.body.textContent).not.toContain('核验结果已保存已用时');
    expect(document.querySelector('.collection-channel.error')?.textContent).toContain('network unavailable');
    await act(async()=>save(await implementation('inspect_batch')));
    expect(document.querySelector('.collection-heading')?.textContent).toContain('核验结果已保存');
    expect(document.body.textContent).toContain('本批适用渠道结论：待处理');
  });
  it('keeps partial channel evidence visible and audits acknowledgement and revocation',async()=>{
    await act(async()=>root.render(<BatchPanel standard={standard} onRestore={async()=>{}}/>));
    await click('读取双渠道并核验');
    expect(calls.captureBoth).toHaveBeenCalledWith(['1122506'],expect.any(Function));
    expect(document.body.textContent).toContain('本批适用渠道结论：待处理');
    expect(document.body.textContent).toContain('network unavailable');
    expect(document.querySelector('.result-card.result-pending')).not.toBeNull();
    expect(document.querySelector('.channel-result.result-pending')).not.toBeNull();
    await click('我已看到整批异常');
    expect(document.body.textContent).toContain('已记录看到异常');
    expect(document.body.textContent).not.toContain('保存整批报告和审计包');
    await click('点击撤销确认');
    expect(calls.native.mock.calls.some(c=>c[0]==='queue_event'&&c[1].event_type==='notification.revoked'&&c[1].audit_context.run_id==='run')).toBe(true);
    calls.captureBoth.mockRejectedValueOnce(new Error('connection lost'));
    await click('读取双渠道并核验');
    expect(document.body.textContent).not.toContain('本批适用渠道结论');
    expect(document.body.textContent).toContain('connection lost');
  });
  it('highlights price differences in red and incomplete evidence in orange with explicit labels',async()=>{
    const rows:BatchRun['result']['rows']=[{code:'1122517',name:'Gift',price_minor:54500,status:'FAIL',channels:{mini_program:{
      status:'FAIL',complete:true,reasons:[],shop_id:'118',shop_name:'Rituals',collection_errors:[],
      matches:[{product_id:'3872349',sku_id:'4321583',price_minor:59500,status:'FAIL'}]}}},
      {code:'1122518',name:'Pouch',price_minor:31000,status:'INCOMPLETE',channels:{wechat_shop:{
        status:'INCOMPLETE',complete:false,reasons:['NOT_FOUND'],shop_id:'shop',shop_name:'Rituals',collection_errors:[],matches:[]}}}];
    await act(async()=>root.render(<ResultCards rows={rows}/>));
    expect(document.querySelector('[data-code="1122517"]')?.classList.contains('result-fail')).toBe(true);
    expect(document.querySelector('[data-code="1122518"]')?.classList.contains('result-pending')).toBe(true);
    expect(document.body.textContent).toContain('差额 +¥50.00');
    expect(document.querySelector('.sku-result.result-fail')).not.toBeNull();
    expect(document.body.textContent).toContain('待处理');
  });
  it('does not show an older run after standard changes during collection',async()=>{
    let finish:(value:unknown[])=>void=()=>{};
    calls.captureBoth.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
    await act(async()=>root.render(<BatchPanel key="std" standard={standard} onRestore={async()=>{}}/>));
    await click('读取双渠道并核验');
    await act(async()=>root.render(<BatchPanel key="none" onRestore={async()=>{}}/>));
    await act(async()=>{finish([]);await Promise.resolve();});
    expect(calls.native.mock.calls.some(c=>c[0]==='inspect_batch')).toBe(false);
    expect(document.body.textContent).not.toContain('本批适用渠道结论');
  });
});

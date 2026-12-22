import React from 'react';
import {cleanup, fireEvent, render, screen, within} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import BusinessOperations from './BusinessOperations';
import type {DispatchSummaryView} from './DispatchSummary';

import {sourceFields,fixtureCoverage} from './managementProjection.fixture';
import {coreRequest} from '../api/core';
vi.mock('../api/core', async original => ({...await original<typeof import('../api/core')>(), coreRequest:vi.fn()}));

const prototype = HTMLDialogElement.prototype;
const dialogMethods = {
  showModal:Object.getOwnPropertyDescriptor(prototype,'showModal'),
  close:Object.getOwnPropertyDescriptor(prototype,'close'),
};
beforeEach(()=>{
  Object.defineProperties(prototype,{
    showModal:{configurable:true,value(this:HTMLDialogElement){this.setAttribute('open','');}},
    close:{configurable:true,value(this:HTMLDialogElement){this.removeAttribute('open');}},
  });
});
afterEach(()=>{
  cleanup();
  for (const [name,descriptor] of Object.entries(dialogMethods)) {
    if (descriptor) Object.defineProperty(prototype,name,descriptor);
    else Reflect.deleteProperty(prototype,name);
  }
});

function dispatch(application_id:string,state:string,count:number,module_id?:string) {
  return {brand_id:'fixture-brand',application_id,state,count,module_id} as DispatchSummaryView['rows'][number];
}

it('呈现 Demo 五个区块并按派发口径读取同一快照',()=>{
  const rows=[dispatch('review','EXECUTION_COMPLETED',3,'P4'),dispatch('collector','FAILED',2,'P1'),
    dispatch('review','OUTCOME_UNKNOWN',4,'P4'),dispatch('release','QUEUED',5,'P3'),dispatch('assets','CANCELLED',2,'P2')];
  render(<BusinessOperations summary={{rows,total:16,error:''}} scopeLabel="全部品牌"/>);
  expect(screen.getAllByRole('heading',{level:2}).map(h=>h.textContent)).toEqual([
    '全业务任务状态','业务状态边界','业务趋势','异常明细','P1–P4 业务域对比',
  ]);
  const metric=(label:string)=>within(screen.getByRole('group',{name:label}));
  const labels=['任务总量','已完成','待执行','失败','UNKNOWN','完成率'];
  expect(screen.getAllByRole('group').slice(1).map(group=>group.getAttribute('aria-label'))).toEqual(labels);
  for (const label of labels) expect(metric(label).getByText('—')).toBeTruthy();
  expect(screen.getByText('尚未接入按日业务终态数据。')).toBeTruthy();
  expect(screen.getByText('当前范围暂无异常数据')).toBeTruthy();

  const compare=screen.getByRole('table',{name:'业务域对比'});
  expect(within(compare).getAllByRole('columnheader').map(cell=>cell.textContent)).toEqual([
    '业务域','任务量','已完成','待执行','失败','UNKNOWN','数据覆盖','操作',
  ]);
  fireEvent.click(screen.getByRole('button',{name:'P3 配置'}));
  expect(screen.getByRole('heading',{name:'P3 配置任务状态'})).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();

  const trigger=within(compare).getByRole('button',{name:'查看P4 复查派发明细'});
  fireEvent.click(trigger);
  const drawer=within(screen.getByRole('dialog',{name:'P4 复查派发明细'}));
  const close=drawer.getByRole('button',{name:'关闭派发明细'});
  expect(document.activeElement).toBe(close);
  const details=drawer.getByRole('table',{name:'业务域派发明细'});
  expect(within(details).getByRole('row',{name:/fixture-brand review 结果待核实 4/})).toBeTruthy();
  expect(within(details).queryByText('collector')).toBeNull();
  expect(drawer.getByText('7').parentElement?.textContent).toBe('平台派发次数 7');
  fireEvent.click(close);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(screen.getByRole('heading',{name:'P3 配置任务状态'})).toBeTruthy();
  expect(screen.getByRole('button',{name:'P3 配置',pressed:true})).toBeTruthy();

  fireEvent.click(screen.getByRole('button',{name:'全部业务'}));
  expect(screen.getByRole('heading',{name:'全业务任务状态'})).toBeTruthy();
  expect(screen.queryByRole('heading',{name:'P4 复查派发明细'})).toBeNull();
});

it('旧版本及非法模块行仅进入总体，不根据应用名推断业务域',()=>{
  const rows=[dispatch('p4-review','EXECUTION_COMPLETED',5),
    dispatch('p1-unknown','FAILED',4,'P9'),dispatch('explicit-module','QUEUED',1,'P2')];
  render(<BusinessOperations summary={{rows,total:10,error:''}} scopeLabel="甲品牌"/>);
  const compare=screen.getByRole('table',{name:'业务域对比'});
  const p4=within(compare).getByRole('row',{name:/P4 复查/});
  expect(within(p4).getByText('未接入')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'P4 复查'}));
  expect(within(screen.getByRole('group',{name:'任务总量'})).getByText('—')).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();

  const trigger=within(p4).getByRole('button',{name:'查看P4 复查派发明细'});
  fireEvent.click(trigger);
  const drawer=screen.getByRole('dialog',{name:'P4 复查派发明细'});
  expect(within(drawer).getByText('没有可核验归属的派发明细。')).toBeTruthy();
  expect(within(drawer).getByText('另有 9 条派发缺少可核验的业务域归属。')).toBeTruthy();
  const escape=new Event('cancel',{cancelable:true});
  fireEvent(drawer,escape);
  expect(escape.defaultPrevented).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it('区分授权错误、读取中和成功返回的业务空态',()=>{
  const renderSummary=(total:number|null,error='')=><BusinessOperations summary={{rows:[],total,error}} scopeLabel="全部品牌"/>;
  const view=render(renderSummary(null));
  expect(screen.getByRole('status').textContent).toContain('正在读取');
  view.rerender(renderSummary(null,'当前账号无权查看派发统计。'));
  expect(screen.getByRole('alert').textContent).toBe('当前账号无权查看派发统计。');
  expect(within(screen.getByRole('group',{name:'任务总量'})).getByText('—')).toBeTruthy();
  view.rerender(renderSummary(0));
  expect(within(screen.getByRole('group',{name:'任务总量'})).getByText('—')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});


it('按品牌日期回读业务快照，部分覆盖不推算全域总量，真实零值可区分', async()=>{
  const scope = {brand:'test-brand',from:'2026-12-01',to:'2026-12-03'};
  const missing = {coverage:fixtureCoverage('NOT_CONNECTED'),state:'NOT_CONNECTED',total:null,completed:null,pending:null,failed:null,unknown:null,confirmed_terminal_count:null};
  const measured = {coverage:fixtureCoverage('FULL',scope.brand,'P1'),state:'AVAILABLE',total:10,completed:3,pending:0,failed:2,unknown:1,confirmed_terminal_count:6};
  const data = {...sourceFields(),brand_id:scope.brand,from:scope.from,to:scope.to,totals:missing,
    domains:['P1','P2','P3','P4'].map(id=>({...(id==='P1'?measured:missing),module_id:id}))};
  vi.mocked(coreRequest).mockResolvedValue(data);
  const show=(brand:string)=><BusinessOperations scope={{...scope,brand}} summary={{rows:[],total:0,error:''}} scopeLabel={brand}/>;
  const view=render(show(scope.brand));
  await screen.findByText('已接入');
  expect(coreRequest).toHaveBeenCalledWith('/admin/business-outcomes?'+new URLSearchParams({
    date_basis:'task_created',from:scope.from,to:scope.to,brand_id:scope.brand}),{signal:expect.any(AbortSignal)});
  const metric=(label:string)=>within(screen.getByRole('group',{name:label}));
  expect(metric('任务总量').getByText('—')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'P1 数据'}));
  expect(metric('待执行').getByText('0')).toBeTruthy();
  expect(metric('完成率').getByText('50%')).toBeTruthy();
  view.rerender(show('其他品牌'));
  await screen.findAllByText('暂不可用');
  expect(metric('任务总量').getByText('—')).toBeTruthy();
});


it('新日期协议拒绝缺覆盖、范围不符及损坏的部分计数',async()=>{
  const brand='scope-a',from='2026-12-01',to='2026-12-02';
  const measured={state:'PARTIAL',total:2,completed:0,pending:1,failed:1,unknown:0,confirmed_terminal_count:1,
    coverage:fixtureCoverage('PARTIAL',brand)};
  const missing={state:'NOT_CONNECTED',total:null,completed:null,pending:null,failed:null,unknown:null,confirmed_terminal_count:null,
    coverage:fixtureCoverage('NOT_CONNECTED')};
  const payload={...sourceFields(),from,to,brand_id:brand,application_id:'',totals:measured,
    domains:['P1','P2','P3','P4'].map(module_id=>({...(module_id==='P4'?measured:missing),module_id}))};
  for(const change of [{coverage:undefined},{coverage:fixtureCoverage('PARTIAL','other')},{coverage:fixtureCoverage('FULL',brand)},
    {pending:3}]) {
    vi.mocked(coreRequest).mockResolvedValue({...payload,totals:{...measured,...change}});
    const view=render(<BusinessOperations scope={{brand,from,to}} summary={{rows:[],total:0,error:''}} scopeLabel="当前品牌"/>);
    await screen.findAllByText('暂不可用');
    expect(within(screen.getByRole('group',{name:'任务总量'})).getByText('—')).toBeTruthy();
    view.unmount();
  }
});

it('范围仍在核对时禁止打开派发明细，范围就绪后恢复入口',()=>{
  const summary={rows:[],total:null,error:''};
  const view=render(<BusinessOperations summary={summary} scopeLabel="全部品牌" detailsDisabled/>);
  const trigger=()=>screen.getByRole<HTMLButtonElement>('button',{name:'查看P1 数据派发明细'});
  expect(trigger().disabled).toBe(true);
  fireEvent.click(trigger());
  expect(screen.queryByRole('dialog')).toBeNull();

  view.rerender(<BusinessOperations summary={{...summary,total:0}} scopeLabel="全部品牌"/>);
  expect(trigger().disabled).toBe(false);
  fireEvent.click(trigger());
  expect(screen.getByRole('dialog',{name:'P1 数据派发明细'})).toBeTruthy();
});


it('合成测试响应中P4完整报告的失败结论显示为存在差异，趋势按业务完成日读取',async()=>{
  const from='2026-12-01',to=from,brand='test-brand';
  const scope={from,to,brand_id:brand,application_id:'',module_id:''};
  vi.mocked(coreRequest).mockImplementation(async (path)=>{
    const req=new URL(path,'https://test.invalid');
    if(req.pathname==='/admin/business-exceptions')return {...scope,...sourceFields(),coverage:fixtureCoverage('PARTIAL',brand),
      state:'AVAILABLE',total:1,items:[{exception_id:'diff-one',brand_id:brand,application_id:'review',module_id:'P4',
        kind:'FAILED',status:'OPEN',task_ref:'task-one',observed_at:from+'T08:00:00Z'}]};
    if(req.pathname==='/admin/business-outcome-trend')return {...scope,...sourceFields('business_completed'),
      coverage:fixtureCoverage('PARTIAL',brand,'P4','business_completed'),items:[{date:from,state:'AVAILABLE',completed:0,failed:1,unknown:0}]};
    throw new Error('其他业务源未接');
  });
  render(<BusinessOperations scope={{brand,from,to}} summary={{rows:[],total:0,error:''}} scopeLabel={brand}/>);
  expect(await screen.findByText('P4 存在差异')).toBeTruthy();
  expect(await screen.findByText('按业务完成日统计 · 部分覆盖，仅统计已接入业务')).toBeTruthy();
  const exceptions=screen.getByRole('region',{name:'异常明细'});
  fireEvent.click(within(exceptions).getByRole('button',{name:'详情'}));
  expect(within(screen.getByRole('dialog',{name:'业务异常详情'})).getByText('存在差异')).toBeTruthy();
  expect(vi.mocked(coreRequest).mock.calls.some(([url])=>url.startsWith('/admin/business-outcome-trend?')&&url.includes('date_basis=business_completed'))).toBe(true);
});

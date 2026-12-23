import React from 'react';
import {afterEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {ApiError,coreRequest} from '../api/core';
import {platformTasksChanged} from '../api/platformTasks';
import PlatformDispatches from './PlatformDispatches';
import DispatchSummary from '../admin/DispatchSummary';
import type {Application} from './catalog';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'owner'}})}));
afterEach(()=>{cleanup();vi.resetAllMocks();});

it('任务筛选保留demo页签与独立数量，应用筛选在搜索区内且空目录不显示无效下拉',async()=>{
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[],next_cursor:'',counts:{all:6,pending:2,running:1,waiting:2,failed:1}});
  const app:Application={application_id:'report',module_id:'P1',name:'日报',actions:['view'],active:true,revision:1};
  const props={brand:'brand',brands:[],searchable:true};
  const view=render(<PlatformDispatches {...props} apps={[app]}/>);
  const tabs=screen.getByRole('group',{name:'任务状态'});
  await waitFor(()=>expect(within(tabs).getByRole('button',{name:'全部 6'})).toBeTruthy());
  expect([...tabs.querySelectorAll('.dw-tab-count')].map(n=>n.textContent)).toEqual(['6','2','1','2','1']);
  expect(screen.getByRole('search',{name:'搜索派发记录'}).contains(screen.getByRole('combobox',{name:'应用'}))).toBe(true);
  view.rerender(<PlatformDispatches {...props} apps={[]}/>);
  expect(screen.queryByRole('combobox',{name:'应用'})).toBeNull();
});
const row={execution_id:'dispatch-A',task_id:'task-A',brand_id:'brand',application_id:'report',state:'FAILED',created_at:'2026-12-02T16:00:00Z'};
async function assertTaskStatus(task:string,status:string){
  const item=(await screen.findByText(task)).closest('li')!;
  expect(within(item).getByText(status)).toBeTruthy();
  return item;
}
it('员工记录可按游标翻页；读取被拒绝时移除上一页',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce({source:'core_executions',items:[row],next_cursor:'next'})
    .mockRejectedValueOnce(new ApiError(403,'PERMISSION_DENIED'));
  render(<PlatformDispatches brand="brand" brands={brands} apps={[report]}/>);
  await assertTaskStatus('task-A','执行失败');
  fireEvent.click(screen.getByText('下一页'));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('dispatch-A')).toBeNull();
  expect(vi.mocked(coreRequest).mock.calls[1][0]).toContain('brand_id=brand&cursor=next');
});
it('按真实任务状态查询，切换状态后从第一页展示待核实结果',async()=>{
  const result={source:'core_executions',items:[row],next_cursor:'next'};
  vi.mocked(coreRequest).mockResolvedValueOnce(result)
    .mockResolvedValueOnce({...result,next_cursor:''})
    .mockResolvedValueOnce({...result,items:[{...row,state:'OUTCOME_UNKNOWN'}],next_cursor:''});
  render(<PlatformDispatches brand="brand" brands={brands} apps={[report]}/>);
  fireEvent.click(await screen.findByText('下一页'));
  await assertTaskStatus('task-A','执行失败');
  fireEvent.click(screen.getByRole('button',{name:'结果待确认'}));
  const unknownRow=await assertTaskStatus('task-A','结果待确认');
  expect(within(unknownRow).queryByText('执行失败')).toBeNull();
  expect(screen.queryByText('上一页')).toBeNull();
  expect(vi.mocked(coreRequest).mock.calls[2][0]).toBe('/me/platform-tasks?brand_id=brand&status=unknown');
});
it('工作总览通过 Core 搜索全量授权记录，翻页保留筛选，清除后返回第一页',async()=>{
  const report:Application={application_id:'report',module_id:'P1',name:'日报',actions:['view'],active:true,revision:1};
  const query=vi.mocked(coreRequest);
  query.mockImplementation(async path=>{
    const params=new URL(path,'http://localhost').searchParams;
    const search=params.get('q');
    if(search==='暂无结果') return {source:'core_executions',items:[],next_cursor:''};
    if(!search) return {source:'core_executions',items:[row],next_cursor:''};
    const next=params.get('cursor')==='search-next';
    const match={...row,task_id:next?'匹配第二页':'当前页原本没有的任务',execution_id:next?'found-2':'found-1'};
    return {source:'core_executions',items:[match],next_cursor:next?'':'search-next'};
  });
  render(<PlatformDispatches brand="brand" brands={brands} apps={[report]} searchable/>);
  fireEvent.change(screen.getByRole('combobox',{name:'应用'}),{target:{value:'report'}});
  fireEvent.click(screen.getByRole('button',{name:/^失败/}));
  await screen.findByText('task-A');
  const input=screen.getByRole('searchbox',{name:'任务编号、执行编号或品牌'});
  const search=screen.getByRole('button',{name:'搜索'});
  fireEvent.change(input,{target:{value:'  品牌 & Demo  '}});
  fireEvent.click(search);
  expect(await screen.findByText('当前页原本没有的任务')).toBeTruthy();
  const lastParams=()=>new URL(query.mock.calls.at(-1)![0],'http://localhost').searchParams;
  expect(Object.fromEntries(lastParams())).toEqual({brand_id:'brand',application_id:'report',view:'tasks',include_counts:'true',status:'failed',q:'品牌 & Demo'});
  fireEvent.click(screen.getByRole('button',{name:'下一页'}));
  expect(await screen.findByText('匹配第二页')).toBeTruthy();
  expect(lastParams().get('q')).toBe('品牌 & Demo');
  expect(lastParams().get('cursor')).toBe('search-next');
  fireEvent.change(input,{target:{value:'暂无结果'}});
  fireEvent.click(search);
  expect(await screen.findByText('没有符合搜索条件的派发记录。')).toBeTruthy();
  expect(lastParams().get('q')).toBe('暂无结果');
  expect(lastParams().has('cursor')).toBe(false);
  expect(screen.queryByText('匹配第二页')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'重置'}));
  expect(await screen.findByText('task-A')).toBeTruthy();
  expect(Object.fromEntries(lastParams())).toEqual({brand_id:'brand',application_id:'report',view:'tasks',include_counts:'true'});
});
it('执行计划仅读取已排期记录，计划时间使用 Core 回传字段',async()=>{
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[{...row,state:'SCHEDULED',scheduled_for:'2026-12-05T02:30:00Z'},
    {...row,execution_id:'no-plan-time',task_id:'task-B',state:'SCHEDULED'}],next_cursor:''});
  render(<PlatformDispatches brand="brand" brands={brands} apps={[report]} planned/>);
  const plannedRow=(await screen.findByText('task-A')).closest('summary')!;
  expect(within(plannedRow).getByText('已排期')).toBeTruthy();
  expect(screen.getByText(new Date('2026-12-05T02:30:00Z').toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}))).toBeTruthy();
  expect(screen.getByText('暂无已核实的计划时间')).toBeTruthy();
  expect(vi.mocked(coreRequest).mock.calls[0][0]).toBe('/me/platform-tasks?brand_id=brand&status=scheduled');
});
it('管理员按品牌日期读取，同一任务的不同派发独立计数，应用筛选同步更新总数',async()=>{
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',from:'2026-12-03',to:'2026-12-03',total:3,items:[
    {...row,count:2},{...row,application_id:'other',count:1}]});
  render(<DispatchSummary brand="brand" brands={[]} range="custom" start="2026-12-03" end="2026-12-03"/>);
  expect(await screen.findByText('3')).toBeTruthy();
  expect(vi.mocked(coreRequest).mock.calls[0][0]).toBe('/admin/platform-task-summary?from=2026-12-03&to=2026-12-03&brand_id=brand');
  fireEvent.change(screen.getByRole('combobox'),{target:{value:'other'}});
  expect(screen.queryByText('3')).toBeNull();
  expect(screen.getAllByText('1').length).toBe(2);
});

it.each([['2026-12-01','brand'],['2026-12-03','other']])('派发统计拒绝错配日期或品牌 %s / %s',async(from,brand_id)=>{
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',from,to:'2026-12-03',total:1,items:[{...row,brand_id,count:1}]});
  render(<DispatchSummary brand="brand" brands={[]} range="custom" start="2026-12-03" end="2026-12-03"/>);
  expect((await screen.findByRole('alert')).textContent).toBe('平台派发统计暂时无法读取。');
  expect(screen.queryByRole('table')).toBeNull();
});

it('重新核对权限时隐藏旧记录，撤权后不再显示',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce({source:'core_executions',items:[row],next_cursor:''})
    .mockRejectedValueOnce(new ApiError(403,'PERMISSION_DENIED'));
  const props={brand:'brand',brands,apps:[report]};
  const view=render(<PlatformDispatches {...props}/>);
  await assertTaskStatus('task-A','执行失败');
  view.rerender(<PlatformDispatches {...props} ready={false}/>);
  expect(screen.queryByText('dispatch-A')).toBeNull();
  view.rerender(<PlatformDispatches {...props}/>);
  await screen.findByRole('alert');
  expect(screen.queryByText('dispatch-A')).toBeNull();
});

it.each([false, true])('当前应用撤权后从第一页读取仍有权查看的记录，计划模式：%s',async(planned)=>{
  const report:Application={application_id:'report',module_id:'P1',name:'日报',actions:['view'],active:true,revision:1};
  const other={...report,application_id:'other',name:'周报'};
  const state=planned?'SCHEDULED':'FAILED';
  const word=planned?'已排期':'执行失败';
  const props={brand:'brand',brands,planned};
  const query=vi.mocked(coreRequest);
  let removed=false;
  query.mockImplementation(async path=>{
    const parameters=new URL(path,'http://localhost').searchParams;
    if (parameters.has('application_id')) {
      if(removed) throw new ApiError(403,'PERMISSION_DENIED');
      const next=parameters.has('cursor');
      return {source:'core_executions',items:[{...row,state,task_id:next?'日报下一页':'日报第一页'}],next_cursor:next?'':'old-page'};
    }
    return {source:'core_executions',items:[{...row,state,execution_id:'dispatch-B',task_id:'可见周报',application_id:'other'}],next_cursor:''};
  });
  const view=render(<PlatformDispatches {...props} apps={[report,other]}/>);
  if(!planned) fireEvent.click(screen.getByRole('button',{name:'失败'}));
  fireEvent.change(screen.getByRole('combobox',{name:'应用'}),{target:{value:'report'}});
  fireEvent.click(await screen.findByText('下一页'));
  await assertTaskStatus('日报下一页',word);
  const beforeRemoval=query.mock.calls.length;
  removed=true;
  view.rerender(<PlatformDispatches {...props} apps={[other]}/>);
  await assertTaskStatus('可见周报',word);
  expect(screen.queryByText('日报下一页')).toBeNull();
  expect(screen.queryByText('上一页')).toBeNull();
  expect(query.mock.calls.slice(beforeRemoval).map(([path])=>path)).toEqual([
    '/me/platform-tasks?brand_id=brand&status='+(planned?'scheduled':'failed'),
  ]);
  view.rerender(<PlatformDispatches {...props} apps={[report,other]}/>);
  await assertTaskStatus('可见周报',word);
  expect((screen.getByRole('combobox',{name:'应用'}) as HTMLSelectElement).value).toBe('');
});

it('沿用确认版的执行记录页签，其他状态仍交给 Core 筛选', async ()=>{
  const query=vi.mocked(coreRequest);
  query.mockResolvedValue({source:'core_executions',items:[],next_cursor:''});
  render(<PlatformDispatches brand="brand" brands={brands} apps={[report]}/>);
  const filters=within(screen.getByRole('group',{name:'执行记录状态'})).getAllByRole('button');
  expect(filters.map(button=>button.textContent)).toEqual(['全部','已完成','失败','结果待确认']);
  expect(filters[0].getAttribute('aria-pressed')).toBe('true');
  for(const [index,status] of [[1,'completed'],[2,'failed'],[3,'unknown']] as const){
    fireEvent.click(filters[index]);
    expect(filters[index].getAttribute('aria-pressed')).toBe('true');
    await waitFor(()=>expect(query).toHaveBeenLastCalledWith('/me/platform-tasks?brand_id=brand&status='+status,expect.any(Object)));
  }

  fireEvent.click(screen.getByText('其他状态'));
  fireEvent.change(screen.getByRole('combobox',{name:'其他任务状态'}),{target:{value:'cancelled'}});
  await waitFor(()=>expect(query).toHaveBeenLastCalledWith('/me/platform-tasks?brand_id=brand&status=cancelled',expect.any(Object)));
  expect(screen.getByText('其他状态 · 已取消')).toBeTruthy();
  expect(filters.every(button=>button.getAttribute('aria-pressed')==='false')).toBe(true);
  fireEvent.click(filters[0]);
  await waitFor(()=>expect(query).toHaveBeenLastCalledWith('/me/platform-tasks?brand_id=brand',expect.any(Object)));
  expect(filters[0].getAttribute('aria-pressed')).toBe('true');
});


const report:Application={application_id:'report',module_id:'P4',name:'报表',
  actions:['view','execute','file.upload'],active:true,revision:1};
const brands=['brand','other'].map(brand_id=>({brand_id,name:brand_id,status:'ACTIVE',access_epoch:1,revision:1}));

it('切换品牌时取消旧查询，迟到的响应不能覆盖当前范围',async()=>{
  const query=vi.mocked(coreRequest);
  let oldReply:(value:unknown)=>void=()=>{};
  query.mockImplementationOnce(()=>new Promise(resolve=>{oldReply=resolve;}))
    .mockResolvedValueOnce({source:'core_executions',items:[{...row,brand_id:'other',task_id:'task-B'}],next_cursor:null});
  const view=render(<PlatformDispatches brand="brand" brands={brands} apps={[report]}/>);
  view.rerender(<PlatformDispatches brand="other" brands={brands} apps={[report]}/>);
  await assertTaskStatus('task-B','执行失败');
  expect(query.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(async()=>oldReply({source:'core_executions',items:[row],next_cursor:null}));
  expect(screen.queryByText('task-A')).toBeNull();
  expect(screen.getByText('task-B')).toBeTruthy();
  expect(query.mock.calls.map(([path])=>path)).toEqual(['/me/platform-tasks?brand_id=brand','/me/platform-tasks?brand_id=other']);
});

it.each([{brand_id:'other'},{application_id:'different'}])('拒绝与当前筛选范围错配的派发记录 %o',async mismatch=>{
  vi.mocked(coreRequest).mockResolvedValueOnce({source:'core_executions',items:[row],next_cursor:null})
    .mockResolvedValueOnce({source:'core_executions',items:[{...row,...mismatch}],next_cursor:null});
  render(<PlatformDispatches brand="brand" brands={brands} apps={[report]}/>);
  await assertTaskStatus('task-A','执行失败');
  fireEvent.change(screen.getByRole('combobox',{name:'应用'}),{target:{value:'report'}});
  expect((await screen.findByRole('alert')).textContent).toContain('暂时无法读取');
  expect(screen.queryByText('task-A')).toBeNull();
});

it.each([{}, {searchable:true}, {moduleId:'P4'}])('只按中台原始记录展示任务，不追加其他来源或推定业务通过 %o',async mode=>{
  const query=vi.mocked(coreRequest);
  const items=[
    {...row,execution_device:'browser',state:'EXECUTION_COMPLETED'},
    {...row,execution_id:'dispatch-B',task_id:'task-B',state:'UNKNOWN'},
    {...row,execution_id:'dispatch-C',task_id:'task-C',state:'CANCELLED',schedule_status:'BLOCKED'},
  ];
  query.mockResolvedValue({source:'core_executions',items,next_cursor:null,counts:{all:3,pending:0,running:0,waiting:1,failed:0}});
  render(<PlatformDispatches brand="brand" brands={brands} apps={[report]} {...mode}/>);
  const completed=await assertTaskStatus('task-A','执行完成');
  expect(completed.textContent).toContain('浏览器插件');
  const unknown=await assertTaskStatus('task-B','结果待确认');
  expect(unknown.textContent).not.toMatch(/员工机|浏览器插件/);
  expect(within(unknown).queryByRole('button',{name:'查看结果'})).toBeNull();
  await assertTaskStatus('task-C','计划未派发');
  const list=completed.closest('ul')!;
  expect(within(list).getAllByRole('listitem')).toHaveLength(3);
  expect(list.querySelector('[data-tone=green]')).toBeNull();
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls[0][0]).toMatch(/^\/me\/platform-tasks\?/);
  if('searchable' in mode)expect(screen.getByRole('button',{name:'全部 3'})).toBeTruthy();
});

it('重新读取后缺少有效计数时不沿用旧数量或推断为零',async()=>{
  const page={source:'core_executions',items:[row],next_cursor:null};
  vi.mocked(coreRequest).mockResolvedValueOnce({...page,counts:{all:1,pending:0,running:0,waiting:0,failed:1}})
    .mockResolvedValueOnce({...page,counts:{all:1,pending:-1,running:0,waiting:0,failed:1}});
  render(<PlatformDispatches brand="brand" brands={brands} apps={[report]} searchable/>);
  await screen.findByRole('button',{name:'全部 1'});
  await act(async()=>{window.dispatchEvent(new Event(platformTasksChanged));});
  expect(screen.getByRole('button',{name:'全部 —'})).toBeTruthy();
  expect(screen.getByText('task-A')).toBeTruthy();
});

it.each([false,true])('全部品牌重新核对时清除已结束任务和计数，旧授权不能沿用，首页=%s',async searchable=>{
  const query=vi.mocked(coreRequest);
  let reply:(result:unknown)=>void=()=>{};
  const old={source:'core_executions',items:[row],next_cursor:null,counts:{all:1,pending:0,waiting:0,running:0,failed:1}};
  query.mockResolvedValueOnce(old).mockImplementationOnce(()=>new Promise(resolve=>{reply=resolve;}));
  const view=render(<PlatformDispatches brand="" brands={brands} apps={[]} searchable={searchable}/>);
  await screen.findByText('task-A');
  if(searchable)expect(screen.getByRole('button',{name:'全部 1'})).toBeTruthy();
  view.rerender(<PlatformDispatches brand="" brands={[brands[1]]} apps={[]} searchable={searchable}/>);
  expect(screen.queryByText('task-A')).toBeNull();
  expect(screen.queryByRole('button',{name:'全部 1'})).toBeNull();
  expect(query).toHaveBeenCalledTimes(2);
  await act(async()=>reply(old));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('task-A')).toBeNull();
});

it('即使品牌清单内容不变，重新核权也要重读已结束的任务',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce({source:'core_executions',items:[row],next_cursor:null})
    .mockResolvedValueOnce({source:'core_executions',items:[],next_cursor:null});
  const view=render(<PlatformDispatches brand="" brands={brands} apps={[]}/>);
  await screen.findByText('task-A');
  view.rerender(<PlatformDispatches brand="" brands={[...brands]} apps={[]}/>);
  expect(await screen.findByText('当前可见范围没有平台派发记录。')).toBeTruthy();
  expect(screen.queryByText('task-A')).toBeNull();
});

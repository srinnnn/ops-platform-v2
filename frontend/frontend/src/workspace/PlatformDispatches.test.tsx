import React from 'react';
import {afterEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {ApiError,coreRequest} from '../api/core';
import * as reviewJobs from '../api/anfBrowserJobs';
import PlatformDispatches from './PlatformDispatches';
import DispatchSummary from '../admin/DispatchSummary';
import type {Application} from './catalog';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'owner'}})}));
afterEach(()=>{cleanup();vi.resetAllMocks();});

const af='e4df136a99874a164cf5910e8f8921c9', hco='ac21743329a6a4f80f7be4438c19c5ef';
const brands=[af,hco,'other'].map(brand_id=>({brand_id,name:brand_id,status:'ACTIVE',access_epoch:1,revision:1}));
const review:Application={application_id:'p4-anf-hco-review',module_id:'P4',name:'活动复查',
  actions:['view','execute','file.upload'],active:true,revision:1};

it('执行记录随品牌切换，取消上次读取并隔离其他应用和品牌',async()=>{
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[],next_cursor:''});
  const jobs=vi.spyOn(reviewJobs,'listJobs').mockImplementation(async brand=>[{
    brand,task_name:brand+'任务',activity_id:'P1',status:'CANCELLED',stage:'CANCELLED',
    read:0,total:0,preparation_id:'example',preview_sha256:'a'.repeat(64),
  }]);
  const apps=[review,{...review,application_id:'report',module_id:'P1',name:'日报'}];
  const show=(brand:string)=><PlatformDispatches brand={brand} brands={brands} apps={apps}/>;
  const view=render(show(af));
  expect(await screen.findByText('ANF任务')).toBeTruthy();
  view.rerender(show(hco));
  expect(screen.queryByText('ANF任务')).toBeNull();
  expect(jobs.mock.calls[0][1].aborted).toBe(true);
  expect(await screen.findByText('HCO任务')).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox',{name:'应用'}),{target:{value:'report'}});
  expect(screen.queryByRole('region',{name:'活动复查记录'})).toBeNull();
  expect(jobs.mock.calls[1][1].aborted).toBe(true);
  expect(jobs.mock.calls.map(([brand])=>brand)).toEqual(['ANF','HCO']);
});

it('未指定品牌、非目标品牌、授权不足及无关工作台不查询插件任务',async()=>{
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[],next_cursor:''});
  const jobs=vi.spyOn(reviewJobs,'listJobs').mockResolvedValue([]);
  const props={brand:af,brands,apps:[review]};
  const view=render(<PlatformDispatches {...props} ready={false}/>);
  for(const override of [
    {brand:''},{brand:'other'},{brands:[]},{planned:true},{moduleId:'P1'},
    {apps:[{...review,active:false}]},{apps:[{...review,module_id:'P1'}]},
    ...review.actions.map(missing=>({apps:[{...review,actions:review.actions.filter(a=>a!==missing)}]})),
  ]) {
    view.rerender(<PlatformDispatches {...props} {...override}/>);
    expect(screen.queryByRole('region',{name:'活动复查记录'})).toBeNull();
  }
  expect(jobs).not.toHaveBeenCalled();
});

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
  render(<PlatformDispatches brand="brand" brands={[]} apps={[]}/>);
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
  render(<PlatformDispatches brand="brand" brands={[]} apps={[]}/>);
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
  render(<PlatformDispatches brand="brand" brands={[]} apps={[report]} searchable/>);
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
  render(<PlatformDispatches brand="brand" brands={[]} apps={[]} planned/>);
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
  const props={brand:'brand',brands:[],apps:[]};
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
  const props={brand:'brand',brands:[],planned};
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
  render(<PlatformDispatches brand="brand" brands={[]} apps={[]}/>);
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
  expect(screen.getByText('其他状态 · 已取消或计划未派发')).toBeTruthy();
  expect(filters.every(button=>button.getAttribute('aria-pressed')==='false')).toBe(true);
  fireEvent.click(filters[0]);
  await waitFor(()=>expect(query).toHaveBeenLastCalledWith('/me/platform-tasks?brand_id=brand',expect.any(Object)));
  expect(filters[0].getAttribute('aria-pressed')).toBe('true');
});


const legacy:reviewJobs.Job={brand:'ANF',task_name:'旧复查',activity_id:'P9',status:'COMPLETED',stage:'COMPLETED',
  read:1,total:1,preparation_id:'old',preview_sha256:'b'.repeat(64)};
const deviceRow={...row,brand_id:af,application_id:review.application_id,state:'EXECUTION_COMPLETED',display_name:'员工机任务'};
const allBrandRows=[af,hco].map((brand_id,index)=>({...deviceRow,brand_id,execution_device:'browser',
  execution_id:'exec-'+index,task_id:'task-'+index,display_name:'平台复查'+index}));
const allBrandJobs:reviewJobs.Job[]=allBrandRows.map((item,index)=>({...legacy,brand:index?'HCO':'ANF',
  task_name:index?'HCO 插件复查':'AF 插件复查',execution_id:item.execution_id,preparation_id:item.task_id}));
const groups=brands.slice(0,2).map(brand=>({brand,apps:[review]}));

it.each([{}, {searchable:true}, {moduleId:'P4'}])('全部品牌同页从原任务读取 AF 和 HCO 各自报告，不追加插件旧单或重复计数 %o',async mode=>{
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:allBrandRows,
    counts:{all:2,pending:0,running:0,waiting:0,failed:0}});
  vi.spyOn(reviewJobs,'listJobs').mockImplementation(async brand=>[
    ...allBrandJobs.filter(job=>job.brand===brand),
    {...legacy,brand},{...legacy,brand,preparation_id:'outside',execution_id:'outside'},
  ]);
  const read=vi.spyOn(reviewJobs,'jobRequest').mockImplementation(async brand=>{
    const original=allBrandJobs.find(job=>job.brand===brand)!;
    return {...original,result:{total:1,sheets:[{sheet_name:brand+' 原表',status:'MATCH',file_unique_count:1,
      backend_unique_count:1,matched_count:1,missing_in_activity:[],extra_in_activity:[]}]}};
  });
  render(<PlatformDispatches brand="" brands={brands} apps={[]} reviewBrands={groups} {...mode}/>);
  for(const job of allBrandJobs){
    const item=within((await screen.findByText(job.task_name)).closest('li')!);
    expect(item.getByText(/浏览器插件/)).toBeTruthy();
    fireEvent.click(item.getByRole('button',{name:'查看结果'}));
    const report=await item.findByRole('region',{name:'商品核对结果'});
    expect(within(report).getByText(job.brand+' 原表')).toBeTruthy();
    expect(read).toHaveBeenCalledWith(job.brand,'get',expect.objectContaining({
      preparation_id:job.preparation_id,execution_id:job.execution_id,
    }),expect.any(AbortSignal));
  }
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
  expect(screen.queryByText(/未收到结果/)).toBeNull();
  if('searchable' in mode)expect(screen.getByRole('button',{name:'全部 2'})).toBeTruthy();
});

it.each([0,1])('全部品牌有一个插件列表读取失败时保留平台计数、其他任务和可读的原报告 %i',async failed=>{
  const other={...row,display_name:'另一应用的任务'};
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[...allBrandRows,other],next_cursor:'next',
    counts:{all:42,pending:9,running:8,waiting:2,failed:1}});
  const available=allBrandJobs[1-failed];
  vi.spyOn(reviewJobs,'listJobs').mockImplementation(async brand=>{
    if(brand===allBrandJobs[failed].brand)throw new ApiError(503,'DEPENDENCY_UNAVAILABLE');
    return [available];
  });
  vi.spyOn(reviewJobs,'jobRequest').mockResolvedValue({...available,result:{total:1,sheets:[{
    sheet_name:'可读的原表',status:'MATCH',file_unique_count:1,backend_unique_count:1,matched_count:1,
    missing_in_activity:[],extra_in_activity:[],
  }]}});
  render(<PlatformDispatches brand="" brands={brands} apps={[]} reviewBrands={groups} searchable/>);
  const item=within((await screen.findByText(available.task_name)).closest('li')!);
  fireEvent.click(item.getByRole('button',{name:'查看结果'}));
  expect(await item.findByText('可读的原表')).toBeTruthy();
  expect(screen.getByText(allBrandRows[failed].display_name)).toBeTruthy();
  expect(screen.getByText(other.display_name)).toBeTruthy();
  expect(screen.getAllByRole('listitem')).toHaveLength(3);
  const tabs=within(screen.getByRole('group',{name:'任务状态'}));
  for(const name of ['全部 42','待执行 9','自动执行中 8','等待确认 2','失败 1'])
    expect(tabs.getByRole('button',{name})).toBeTruthy();
});

it.each(['QUEUED','RUNNING'] as const)('全部品牌的 %s 插件任务不增加取消入口，单品牌保留原入口',async status=>{
  const job:reviewJobs.Job={...allBrandJobs[0],status,stage:status==='QUEUED'?'QUEUED':'READ',read:0};
  const item={...allBrandRows[0],state:status,display_name:job.task_name};
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[item]});
  vi.spyOn(reviewJobs,'listJobs').mockImplementation(async brand=>brand===job.brand?[job]:[]);
  const view=render(<PlatformDispatches brand="" brands={brands} apps={[]} reviewBrands={groups}/>);
  await screen.findByText(job.task_name);
  await waitFor(()=>expect(screen.queryByText('正在读取插件任务…')).toBeNull());
  expect(screen.queryByRole('button',{name:'取消任务'})).toBeNull();
  view.rerender(<PlatformDispatches brand={af} brands={brands} apps={[review]}/>);
  expect(await screen.findByRole('button',{name:'取消任务'})).toBeTruthy();
});

it('全部品牌按各品牌独立授权读取插件，撤权即移除原报告，不借用其他品牌的权限',async()=>{
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:allBrandRows});
  const jobs=vi.spyOn(reviewJobs,'listJobs').mockImplementation(async brand=>allBrandJobs.filter(job=>job.brand===brand));
  const show=(allowed:string)=><PlatformDispatches brand="" brands={brands} apps={[review]}
    reviewBrands={groups.map(group=>group.brand.brand_id===allowed?group:{...group,apps:[{...review,actions:['view']}]})}/>;
  const view=render(show(af));
  expect(await screen.findByText(allBrandJobs[0].task_name)).toBeTruthy();
  expect(screen.queryByText(allBrandJobs[1].task_name)).toBeNull();
  expect(jobs.mock.calls.map(([brand])=>brand)).toEqual(['ANF']);
  view.rerender(show(hco));
  expect(screen.queryByText(allBrandJobs[0].task_name)).toBeNull();
  expect(jobs.mock.calls[0][1].aborted).toBe(true);
  expect(await screen.findByText(allBrandJobs[1].task_name)).toBeTruthy();
  expect(jobs.mock.calls.map(([brand])=>brand)).toEqual(['ANF','HCO']);
});

it('全部品牌不把错品牌、错任务号、错执行号或历史员工机的插件记录关联到当前行',async()=>{
  const employee={...deviceRow,execution_device:'employee'};
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[...allBrandRows,employee]});
  vi.spyOn(reviewJobs,'listJobs').mockImplementation(async brand=>brand==='ANF'?[
    {...allBrandJobs[1],brand,task_name:'错品牌的旧报告'}, {...allBrandJobs[0],preparation_id:'other'},
    {...allBrandJobs[0],execution_id:'other'}, {...legacy,execution_id:employee.execution_id,preparation_id:employee.task_id},
  ]:[allBrandJobs[1]]);
  render(<PlatformDispatches brand="" brands={brands} apps={[]} reviewBrands={groups}/>);
  expect(await screen.findByText(allBrandJobs[1].task_name)).toBeTruthy();
  expect(screen.getByText(allBrandRows[0].display_name)).toBeTruthy();
  const history=screen.getByText(employee.display_name).closest('li')!;
  expect(history.textContent).toContain('员工机');
  expect(history.textContent).not.toContain('浏览器插件');
  expect(screen.getAllByRole('listitem')).toHaveLength(3);
});

it('活动详情暂缺时按中台记录标注设备，不从缺少插件明细推测员工机',async()=>{
  const items=['browser','employee',undefined].map((execution_device,index)=>({
    ...deviceRow,execution_device,execution_id:'history'+index,display_name:'历史复查'+index,
  }));
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items});
  vi.spyOn(reviewJobs,'listJobs').mockResolvedValue([]);
  render(<PlatformDispatches brand={af} brands={brands} apps={[review]}/>);
  expect((await screen.findByText('历史复查0')).closest('li')?.textContent).toContain('浏览器插件');
  expect(screen.getByText('历史复查1').closest('li')?.textContent).toContain('员工机');
  expect(screen.getByText('历史复查2').closest('li')?.textContent).not.toMatch(/员工机|浏览器插件/);
});
it.each([{}, {searchable:true}, {moduleId:'P4'}])('工作台、首页和执行记录共用同一列表，保留旧任务且结论未知时不展示绿色完成 %o',async mode=>{
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[deviceRow],counts:{all:1,pending:0,running:0,waiting:0,failed:0}});
  vi.spyOn(reviewJobs,'listJobs').mockResolvedValue([legacy]);
  render(<PlatformDispatches brand={af} brands={brands} apps={[review]} {...mode}/>);
  const plugin=(await screen.findByText('旧复查')).closest('ul')!;
  expect((await screen.findByText('员工机任务')).closest('ul')).toBe(plugin);
  expect(screen.queryByText('活动复查记录')).toBeNull();
  expect(screen.queryByText('刷新核对记录')).toBeNull();
  expect(within(plugin).getByText(/浏览器插件/)).toBeTruthy();
  expect(within(plugin).getAllByText('待查看结论')).toHaveLength(2);
  expect(within(plugin).getAllByText('执行结束')).toHaveLength(2);
  expect(screen.getByText('旧复查').closest('li')?.textContent).not.toContain('创建于');
  expect(screen.getByText('员工机任务').closest('li')?.textContent).toContain('创建于 '+new Date(deviceRow.created_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}));
  expect(plugin.querySelector('[data-tone=green]')).toBeNull();
  if('searchable' in mode){
    expect(screen.getByRole('button',{name:'全部 2'})).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox'),{target:{value:'P8'}});
    expect(screen.queryByText('旧复查')).toBeNull();
    fireEvent.change(screen.getByRole('searchbox'),{target:{value:'p9'}});
    expect(await screen.findByText('旧复查')).toBeTruthy();
  } else if(!('moduleId' in mode)){
    fireEvent.click(screen.getByRole('button',{name:'失败'}));
    expect(screen.queryByText('旧复查')).toBeNull();
  }
});

it.each([af,hco])('任务先于插件关联记录返回时不猜测执行设备，关联后按原编号只显示一行 %s',async brand=>{
  const item={...deviceRow,brand_id:brand,state:'QUEUED',display_name:'新提交的复查'};
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[item]});
  const linked:reviewJobs.Job={...legacy,brand:brand===af?'ANF':'HCO',execution_id:item.execution_id,preparation_id:item.task_id,
    task_name:item.display_name,status:'QUEUED',stage:'QUEUED',read:0,total:0};
  const jobs=vi.spyOn(reviewJobs,'listJobs').mockResolvedValueOnce([]).mockResolvedValue([linked]);
  render(<PlatformDispatches brand={brand} brands={brands} apps={[review]}/>);
  const initial=(await screen.findByText('新提交的复查')).closest('li')!;
  await waitFor(()=>expect(jobs).toHaveBeenCalled());
  expect(initial.textContent).not.toMatch(/员工机|浏览器插件/);
  fireEvent.click(screen.getByRole('button',{name:'刷新派发记录'}));
  expect(await screen.findByText('等待插件接单')).toBeTruthy();
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  expect(screen.getByRole('listitem').textContent).toContain('浏览器插件');
});

it('已关联的平台任务只呈现一次，等待公共组件接单，不提供提前启动入口',async()=>{
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[{...deviceRow,state:'QUEUED'}]});
  const linked={...legacy,execution_id:deviceRow.execution_id,preparation_id:deviceRow.task_id,status:'QUEUED' as const,stage:'QUEUED' as const,read:0,total:0};
  vi.spyOn(reviewJobs,'listJobs').mockResolvedValue([linked]);
  render(<PlatformDispatches brand={af} brands={brands} apps={[review]} moduleId="P4"/>);
  expect(await screen.findByText('等待插件接单')).toBeTruthy();
  expect(screen.getByText('旧复查').closest('li')?.textContent).toContain('创建于 '+new Date(deviceRow.created_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}));
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  expect(screen.queryByText('连接原任务')).toBeNull();
  expect(screen.queryByText('员工机任务')).toBeNull();
});

it('只有原计划明确阻止派发时才区分系统阻止和本人取消，过期插件状态不能覆盖',async()=>{
  const blocked={...deviceRow,display_name:'未派发的计划',state:'CANCELLED',execution_device:'browser',schedule_status:'BLOCKED'};
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[blocked]});
  vi.spyOn(reviewJobs,'listJobs').mockResolvedValue([{...legacy,execution_id:blocked.execution_id,preparation_id:blocked.task_id,status:'FAILED',stage:'FAILED'}]);
  render(<PlatformDispatches brand={af} brands={brands} apps={[review]}/>);
  const item=(await screen.findByText('未派发的计划')).closest('li')!;
  expect(item.textContent).toContain('计划未派发');
  expect(item.textContent).not.toMatch(/已取消|核对未完成/);
});
it('中台已取消的计划不受旧插件超时状态影响',async()=>{
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[{...deviceRow,display_name:'取消的计划',state:'CANCELLED',execution_device:'browser'}]});
  vi.spyOn(reviewJobs,'listJobs').mockResolvedValue([{...legacy,execution_id:deviceRow.execution_id,preparation_id:deviceRow.task_id,status:'FAILED',stage:'FAILED'}]);
  render(<PlatformDispatches brand={af} brands={brands} apps={[review]}/>);
  expect((await screen.findByText('取消的计划')).closest('li')?.textContent).toContain('已取消');
  expect(screen.queryByText('核对未完成')).toBeNull();
});
it('中台执行已结束，插件的旧排队记录不能让任务退回等待接单',async()=>{
  const item={...deviceRow,brand_id:hco,display_name:'已结束的复查'};
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[item]});
  vi.spyOn(reviewJobs,'listJobs').mockResolvedValue([{...legacy,brand:'HCO',execution_id:item.execution_id,
    preparation_id:item.task_id,status:'QUEUED',stage:'QUEUED',read:0,total:0}]);
  render(<PlatformDispatches brand={hco} brands={brands} apps={[review]}/>);
  const record=await assertTaskStatus(item.display_name,'待查看结论');
  expect(await within(record).findByText(/浏览器插件/)).toBeTruthy();
  expect(screen.queryByText('等待插件接单')).toBeNull();
});
it.each(['UNKNOWN','OUTCOME_UNKNOWN'])('平台结果待确认时不采用原插件的完成状态 %s',async state=>{
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[{...deviceRow,state}]});
  vi.spyOn(reviewJobs,'listJobs').mockResolvedValue([{...legacy,execution_id:deviceRow.execution_id,preparation_id:deviceRow.task_id}]);
  render(<PlatformDispatches brand={af} brands={brands} apps={[review]}/>);
  const item=await assertTaskStatus(deviceRow.display_name,'结果待确认');
  expect(within(item).getByText('结果待确认').getAttribute('data-tone')).toBe('amber');
  expect(screen.queryByText(legacy.task_name)).toBeNull();
});
it('关联任务排期未到不启动，结束失败不再走独立复查的恢复',async()=>{
  const core=vi.mocked(coreRequest);
  core.mockResolvedValueOnce({source:'core_executions',items:[{...deviceRow,state:'SCHEDULED'}]})
    .mockResolvedValue({source:'core_executions',items:[{...deviceRow,state:'FAILED'}]});
  const linked={...legacy,execution_id:deviceRow.execution_id,preparation_id:deviceRow.task_id,read:0,total:0};
  vi.spyOn(reviewJobs,'listJobs').mockResolvedValueOnce([{...linked,status:'QUEUED',stage:'QUEUED'}])
    .mockResolvedValue([{...linked,status:'FAILED',stage:'FAILED'}]);
  render(<PlatformDispatches brand={af} brands={brands} apps={[review]}/>);
  expect(await screen.findByText('已排期')).toBeTruthy();
  expect(screen.queryByText('连接原任务')).toBeNull();
  expect(screen.queryByText('取消任务')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'刷新派发记录'}));
  expect(await screen.findByText('核对未完成')).toBeTruthy();
  expect(screen.queryByText('恢复原任务')).toBeNull();
  expect(screen.queryByText(/恢复原任务会/)).toBeNull();
});

it('已登记的插件任务遇到平台列表短暂未同步仍保留排期，不能提前连接',async()=>{
  vi.mocked(coreRequest).mockResolvedValue({source:'core_executions',items:[],next_cursor:''});
  const linked={...legacy,execution_id:'exec',scheduled_for:'2030-01-01T10:00:00Z',status:'QUEUED' as const,
    stage:'QUEUED' as const,read:0,total:0};
  vi.spyOn(reviewJobs,'listJobs').mockResolvedValue([linked]);
  render(<PlatformDispatches brand={af} brands={brands} apps={[review]} moduleId="P4"/>);
  expect(await screen.findByText('已排期')).toBeTruthy();
  expect(screen.getByText(/中台确认派发后/)).toBeTruthy();
  expect(screen.queryByText('等待插件接单')).toBeNull();
  expect(screen.queryByText('连接原任务')).toBeNull();
  expect(screen.queryByText('取消任务')).toBeNull();
});

it.each([af,hco])('插件列表缺项时按本人原单核实登记，同页员工机仍保持原状态 %s',async brand=>{
  const rows=['missing','unknown','registered','computer','unidentified'].map(id=>({...deviceRow,brand_id:brand,state:'QUEUED',
    execution_id:'exec-'+id,task_id:id,display_name:id}));
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path.startsWith('/me/platform-tasks?'))return {source:'core_executions',items:rows,next_cursor:'next-page'};
    const item=rows.find(row=>path.startsWith('/me/review-collections/'+row.task_id+'?'))!;
    return {...item,employee_id:'owner',module_id:'P4',revision:1,review_outcome:'UNKNOWN',collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'},
      ...(item.task_id==='computer'?{start_status:'AUTO'}:item.task_id==='unidentified'?{}:{execution_device:'browser'})};
  });
  vi.spyOn(reviewJobs,'listJobs').mockResolvedValue([]);
  const check=vi.spyOn(reviewJobs,'browserRegistration').mockImplementation(async scope=>{
    expect(scope.brand_id).toBe(brand);
    expect(scope.execution_id).toBe('exec-'+scope.task_id);
    if(scope.task_id==='missing')return 'missing';
    if(scope.task_id==='registered')return 'registered';
    throw new ApiError(404,'JOB_READ_FAILED');
  });
  render(<PlatformDispatches brand={brand} brands={brands} apps={[review]} searchable/>);
  for(const [id,label] of [['missing','插件待登记'],['unknown','插件登记待核实'],['registered','等待插件接单'],['computer','排队中'],['unidentified','待核对执行状态']]){
    const item=(await screen.findByText(id)).closest('li')!;
    expect(await within(item).findByText(label)).toBeTruthy();
  }
  expect(check).toHaveBeenCalledTimes(3);
  expect(screen.getAllByText('排队中')).toHaveLength(1);
});

it('同执行编号的其他原单和不匹配的详情都不能证明已登记',async()=>{
  const item={...deviceRow,state:'QUEUED'};
  vi.spyOn(reviewJobs,'listJobs').mockResolvedValue([{...legacy,execution_id:item.execution_id,
    status:'QUEUED',stage:'QUEUED',read:0,total:0}]);
  vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/platform-tasks?')?
    {source:'core_executions',items:[item]}:{...item,employee_id:'owner',module_id:'P4',revision:1,review_outcome:'UNKNOWN',
      execution_id:'other',execution_device:'browser',collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'}});
  const check=vi.spyOn(reviewJobs,'browserRegistration');
  render(<PlatformDispatches brand={af} brands={brands} apps={[review]}/>);
  await waitFor(()=>expect(coreRequest).toHaveBeenCalledWith(expect.stringContaining('/me/review-collections/'),expect.anything()));
  expect(screen.getByText('待核对执行状态')).toBeTruthy();
  expect(screen.queryByText(/开始接单|等待插件接单|插件待登记|排队中/)).toBeNull();
  expect(check).not.toHaveBeenCalled();
});

it('全部品牌下定时任务保留计划时间，未登记的原单在重新核实后更新',async()=>{
  const pending={...deviceRow,state:'SCHEDULED',scheduled_for:'2030-01-01T10:00:00Z'};
  vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/platform-tasks?')?
    {source:'core_executions',items:[{...pending}]}:{...pending,employee_id:'owner',module_id:'P4',revision:1,
      review_outcome:'UNKNOWN',execution_device:'browser',schedule_id:'s1',schedule_status:'SCHEDULED',
      collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'}});
  const check=vi.spyOn(reviewJobs,'browserRegistration').mockResolvedValueOnce('missing').mockResolvedValue('registered');
  render(<PlatformDispatches brand="" brands={brands} apps={[]} planned/>);
  expect(await screen.findByText('插件待登记')).toBeTruthy();
  expect(screen.queryByText(/p4-anf-hco-review/)).toBeNull();
  expect(screen.getByRole('time').getAttribute('datetime')).toBe(pending.scheduled_for);
  fireEvent.click(screen.getByRole('button',{name:'刷新执行计划'}));
  expect(await screen.findByText('已排期')).toBeTruthy();
  expect(check).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/等待插件接单|排队中/)).toBeNull();
});

it.each(['',af])('排期任务在当前页自动转为完成后取回原插件报告，范围 %s',async brand=>{
  const item=allBrandRows[0], job=allBrandJobs[0];
  let tick:()=>void=()=>{throw Error('未开始轮询');};
  const interval=vi.spyOn(window,'setInterval').mockImplementation((handler,delay)=>{
    if(delay===30000)tick=handler as ()=>void;
    return 77 as unknown as ReturnType<typeof window.setInterval>;
  });
  try{
    const scheduled_for='2026-12-20T08:00:00Z';
    vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/platform-tasks')?
      {source:'core_executions',items:[{...item,state:finished?'EXECUTION_COMPLETED':'SCHEDULED',scheduled_for}]}:{});
    let finished=false;
    vi.spyOn(reviewJobs,'listJobs').mockImplementation(async code=>code!==job.brand?[]:finished?[job]:
      [{...job,status:'QUEUED',stage:'QUEUED',read:0,scheduled_for}]);
    await act(async()=>{render(<PlatformDispatches brand={brand} brands={brands} apps={[review]} reviewBrands={groups}/>);});
    expect(screen.queryByText(job.task_name)).toBeNull();
    finished=true;
    await act(async()=>tick());
    const result=within(screen.getByText(job.task_name).closest('li')!);
    expect(result.getByRole('button',{name:'查看结果'})).toBeTruthy();
  } finally {interval.mockRestore();}
});

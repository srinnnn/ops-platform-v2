import React from 'react';
import {reviewCollectionFixture} from '../test/reviewCollectionFixture';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {ApiError} from '../api/core';
import {readReviewCollection, readReviewCollections, type ReviewCollection} from '../api/reviewCollections';
import ReviewCollections, {CollectionDetail} from './ReviewCollections';

vi.mock('../api/reviewCollections', async original => ({...await original<typeof import('../api/reviewCollections')>(),
  readReviewCollection:vi.fn(),readReviewCollections:vi.fn()}));
const list = vi.mocked(readReviewCollections), detail = vi.mocked(readReviewCollection);
const brandId = 'e4df136a99874a164cf5910e8f8921c9';
const facts = reviewCollectionFixture('af_hco_collection_details_v1.json');
const props = {actorId:'admin-fixture',brandId,from:'2026-12-07',to:'2026-12-07'};
const task = (): ReviewCollection => ({task_id:'task-fixture',employee_id:'employee-fixture',brand_id:brandId,
  application_id:'p4-anf-hco-review',module_id:'P4',revision:1,state:'COMPLETED',review_outcome:'FAIL',
  collection:{...structuredClone(facts),source_state:'AVAILABLE'},review_result:{source_state:'NOT_CONNECTED',outcome:'UNKNOWN'}});
beforeEach(()=>{list.mockReset();detail.mockReset();});
afterEach(cleanup);

it('排期仍在原详情区按北京时间显示，未到点不伪装执行完成',()=>{
  render(<CollectionDetail task={{...task(),state:'SCHEDULED',schedule_id:'plan-fixture',scheduled_for:'2035-01-02T02:00:00Z',schedule_status:'SCHEDULED',review_outcome:'UNKNOWN',review_result:{source_state:'NOT_CONNECTED',outcome:'UNKNOWN'}}}/>);
  expect(screen.getByText('已排期')).toBeTruthy();expect(screen.getByText('计划执行时间')).toBeTruthy();
  expect(screen.getByText('2035/1/2 10:00:00')).toBeTruthy();expect(screen.queryByText('执行完成')).toBeNull();
});

it('管理端合成历史不标作真实业务读取',()=>{
  render(<CollectionDetail admin task={{...task(),collection_source_mode:'SIT_SYNTHETIC_ACCEPTANCE'}}/>);
  expect(screen.getByText('SIT合成联调')).toBeTruthy();
  expect(screen.queryByText(/业务系统查询|业务页面读取/)).toBeNull();
});

it('沿用详情区并展示producer真实分母，执行完成不等于复查通过或文件归档', async ()=>{
  list.mockResolvedValue({items:[task()],next_cursor:null});detail.mockResolvedValue(task());
  render(<ReviewCollections {...props}/>);
  fireEvent.click(await screen.findByRole('button',{name:'查看采集'}));
  const table = await screen.findByRole('table',{name:'实际采集进度'});
  expect(within(table).getByRole('row',{name:'商品记录（条） 350 350 完整'})).toBeTruthy();
  expect(within(table).getByRole('row',{name:'活动清单（个） 4 4 未完整'})).toBeTruthy();
  expect(within(table).getByRole('row',{name:'活动详情（有效候选） 1 2 —'})).toBeTruthy();
  expect(screen.getAllByText('执行完成').length).toBeGreaterThan(0);
  expect(screen.getByText('存在差异或冲突')).toBeTruthy();
  expect(screen.getByText('尚未核验完成')).toBeTruthy();
  expect(list.mock.calls[0][1]).toEqual({from:props.from,to:props.to,date_basis:'task_created'});
  expect(detail.mock.calls[0][1]).toBe('task-fixture');
});

it('从未知状态打开同一任务时保留列表的日期口径，不误读旧的排队投影',async()=>{
  const unknown={...task(),state:'UNKNOWN' as const};
  list.mockResolvedValue({items:[unknown],next_cursor:null});
  detail.mockImplementation(async (_scope,_id,_signal,basis)=>basis==='task_created'?unknown:{...unknown,state:'QUEUED'});
  render(<ReviewCollections {...props}/>);
  fireEvent.click(await screen.findByRole('button',{name:'查看采集'}));
  const region=await screen.findByRole('region',{name:'复查采集详情'});
  expect(within(region).getByText('执行状态').nextElementSibling?.textContent).toBe(screen.getByRole('row',{name:/task-fixture/}).children[2].textContent);
  expect(detail.mock.calls[0][3]).toBe('task_created');
});
it('未知进度明确保留未知，已验证零保持零', ()=>{
  const {rerender} = render(<CollectionDetail task={{...task(),collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'}}}/>);
  expect(screen.getByText('此任务尚未接入采集进度，数量与完整性未知。')).toBeTruthy();
  expect(screen.queryByRole('table')).toBeNull();
  const value = task();
  if (value.collection.source_state === 'AVAILABLE') value.collection.products = {records:0,total:null,pages:0,complete:null};
  rerender(<CollectionDetail task={value}/>);
  expect(screen.getByRole('row',{name:'商品记录（条） 0 未知 待核实'})).toBeTruthy();
});

it('范围变化清除旧数据并取消旧读取，不把授权失败呈现为空数据',async ()=>{
  list.mockResolvedValueOnce({items:[task()],next_cursor:null});
  const {rerender} = render(<ReviewCollections {...props}/>);
  await screen.findByText('task-fixture');
  const signal = list.mock.calls[0][2];
  list.mockRejectedValueOnce(new ApiError(403,'PERMISSION_DENIED'));
  rerender(<ReviewCollections {...props} brandId="ac21743329a6a4f80f7be4438c19c5ef"/>);
  expect(signal?.aborted).toBe(true);
  expect(screen.queryByText('task-fixture')).toBeNull();
  expect(await screen.findByRole('alert')).toHaveProperty('textContent','当前无权查看复查采集记录。');
  expect(screen.queryByText('当前范围没有可核实的采集记录。')).toBeNull();
});

it('仅显式刷新和状态筛选重新读取，分页失败不重放已消费cursor',async ()=>{
  list.mockResolvedValueOnce({items:[task()],next_cursor:'cursor-fixture'});
  render(<ReviewCollections {...props}/>);
  list.mockRejectedValueOnce(new ApiError(503,'UNAVAILABLE'));
  fireEvent.click(await screen.findByRole('button',{name:'加载更多采集'}));
  await waitFor(()=>expect(list).toHaveBeenCalledTimes(2));
  await screen.findByRole('alert');
  expect(screen.queryByRole('button',{name:'加载更多采集'})).toBeNull();
  list.mockResolvedValue({items:[],next_cursor:null});
  fireEvent.change(screen.getByRole('combobox',{name:'复查采集任务状态'}),{target:{value:'RUNNING'}});
  await screen.findByText('当前范围没有可核实的采集记录。');
  expect(list.mock.calls.at(-1)?.[1]).toEqual({from:props.from,to:props.to,date_basis:'task_created',state:'RUNNING'});
});

it('其他品牌或应用不读取AF/HCO记录',()=>{
  const {rerender} = render(<ReviewCollections {...props} brandId="other-brand"/>);
  rerender(<ReviewCollections {...props} application="other-app"/>);
  expect(list).not.toHaveBeenCalled();
});

it('旧品牌列表和详情在切换后延迟返回也不能带回旧数据',async ()=>{
  let oldList!: (value: {items: ReviewCollection[]; next_cursor: null})=>void;
  list.mockReturnValueOnce(new Promise(resolve=>{oldList=resolve;}));
  const {rerender} = render(<ReviewCollections {...props}/>);
  list.mockResolvedValueOnce({items:[],next_cursor:null});
  rerender(<ReviewCollections {...props} brandId="ac21743329a6a4f80f7be4438c19c5ef"/>);
  await screen.findByText('当前范围没有可核实的采集记录。');
  await act(async ()=>oldList({items:[task()],next_cursor:null}));
  expect(screen.queryByText('task-fixture')).toBeNull();
  list.mockResolvedValueOnce({items:[task()],next_cursor:null});
  rerender(<ReviewCollections {...props}/>);
  let oldDetail!: (value: ReviewCollection)=>void;
  detail.mockReturnValueOnce(new Promise(resolve=>{oldDetail=resolve;}));
  fireEvent.click(await screen.findByRole('button',{name:'查看采集'}));
  list.mockResolvedValueOnce({items:[],next_cursor:null});
  rerender(<ReviewCollections {...props} brandId="ac21743329a6a4f80f7be4438c19c5ef"/>);
  await screen.findByText('当前范围没有可核实的采集记录。');
  await act(async ()=>oldDetail(task()));
  expect(screen.queryByRole('region',{name:'复查采集详情'})).toBeNull();
  expect(screen.queryByText('任务 task-fixture')).toBeNull();
});


it('原详情明确对象、可信起止及耗时，失败数不由未读取数推算',()=>{
  const value=task();if(value.collection.source_state!=='AVAILABLE')throw Error('fixture');
  value.shop_id='ANF0S01';value.execution_id='execution-fixture';value.employee_name='合成员工';
  value.collection.started_at='2026-12-07T10:00:00Z';value.collection.finished_at='2026-12-07T10:02:00.500Z';
  value.collection.updated_at='2026-12-07T10:02:00.500Z';value.collection.activities.details_failed=1;
  render(<CollectionDetail task={value} admin/>);
  expect(screen.getByText('ANF0S01')).toBeTruthy();expect(screen.getByText('execution-fixture')).toBeTruthy();expect(screen.getByText('合成员工 · employee-fixture')).toBeTruthy();
  expect(screen.getByText('120.5 秒')).toBeTruthy();expect(screen.getByRole('row',{name:'详情读取失败（个） 1 — —'})).toBeTruthy();
  expect(screen.getByText('尚无可核实的关联回执，不能据此认定没有历史回执。')).toBeTruthy();
});
it('正在采集仅显示截至最近真实回传用时，未报告详情失败不补零',()=>{
  const value=task();if(value.collection.source_state!=='AVAILABLE')throw Error('fixture');
  value.collection.state='RUNNING';value.collection.started_at='2026-12-07T10:00:00Z';value.collection.finished_at=null;value.collection.updated_at='2026-12-07T10:00:02Z';
  render(<CollectionDetail task={value}/>);expect(screen.getByText('截至最近回传用时')).toBeTruthy();expect(screen.getByText('2 秒')).toBeTruthy();
  expect(screen.getByRole('row',{name:'详情读取失败（个） 未知 — —'})).toBeTruthy();
});
it('员工筛选携带原编号并清除旧读取，非法输入不发查询',async()=>{
  list.mockResolvedValue({items:[task()],next_cursor:null});render(<ReviewCollections {...props}/>);
  await screen.findByText('task-fixture');const original=list.mock.calls[0][2];
  fireEvent.change(screen.getByLabelText('员工编号'),{target:{value:'employee-fixture'}});fireEvent.click(screen.getByRole('button',{name:'筛选员工'}));
  await waitFor(()=>expect(list).toHaveBeenLastCalledWith(expect.objectContaining({employeeId:'employee-fixture'}),{from:props.from,to:props.to,date_basis:'task_created'},expect.any(AbortSignal)));
  expect(original?.aborted).toBe(true);const count=list.mock.calls.length;
  fireEvent.change(screen.getByLabelText('员工编号'),{target:{value:'invalid employee'}});fireEvent.click(screen.getByRole('button',{name:'筛选员工'}));
  expect(await screen.findByRole('alert')).toHaveProperty('textContent','请输入有效的员工编号。');expect(list).toHaveBeenCalledTimes(count);
});

it('AF 管理入口保留任务占用筛选、统计与已完成任务的核实入口',async()=>{
  const held={...task(),shop_id:'fixture-store',execution_id:'exec-1',recovery:{device_suffix:'ABC123',store_held:true,recovery_mode:'NONE' as const}};
  list.mockResolvedValue({items:[held],next_cursor:null});
  detail.mockResolvedValue({...task(),shop_id:'fixture-store',execution_id:'exec-1'});
  render(<ReviewCollections {...props} application="p4-anf-hco-review"/>);
  const suffix=await screen.findByLabelText('电脑尾号');
  expect(screen.getByText('占用中',{selector:'td'})).toBeTruthy();
  fireEvent.change(suffix,{target:{value:'333'}});
  expect(screen.queryByText(held.task_id)).toBeNull();
  fireEvent.change(suffix,{target:{value:'123'}});
  fireEvent.change(screen.getByLabelText('店铺编号'),{target:{value:'fixture-store'}});
  fireEvent.change(screen.getByLabelText('占用状态'),{target:{value:'held'}});
  fireEvent.click(screen.getByRole('button',{name:'查看采集'}));
  expect(await screen.findByRole('region',{name:'复查采集详情'})).toBeTruthy();
  expect(screen.getByRole('button',{name:'核实店铺和电脑状态'})).toBeTruthy();
  expect(list).toHaveBeenCalledTimes(1);
});

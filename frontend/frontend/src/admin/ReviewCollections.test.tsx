import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import ReviewCollections from './ReviewCollections';
import {coreRequest} from '../api/core';
vi.mock('../api/core',()=>({coreRequest:vi.fn()}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
const scope={brand:'fixture-brand',from:'2026-12-09',to:'2026-12-10'};
const row={task_id:'a'.repeat(32),brand_id:scope.brand,application_id:'p4-bape-price-verification',employee_id:'fixture-employee',state:'COMPLETED',operation:'price_review',shop_id:'fixture-shop',outcome:'FAIL',binding_state:'BOUND',collection:{state:'COMPLETE'},timing:{executionMs:12,deliveryMs:null}};
const summary={source_state:'AVAILABLE',total:25,outcomes:{PASS:20,FAIL:1,UNKNOWN:4},exception_count:1};
it.each(['p4-biore-review','p4-aape-price-verification','p4-nespresso-price-review'])('%s 核验不完整仍可读回监控',async application=>{
  const item={...row,application_id:application,outcome:'INCOMPLETE'};
  const stats={...summary,total:26,outcomes:{...summary.outcomes,INCOMPLETE:1}};
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?stats:{source_state:'AVAILABLE',items:[item],next_cursor:null});
  render(<ReviewCollections scope={{...scope,application}}/>);
  expect(await screen.findByText('26')).toBeTruthy();
  expect(screen.getByText('核验不完整').nextElementSibling?.textContent).toBe('1');
  expect(screen.getByText('不完整')).toBeTruthy();
});
it('分页读取不缩小总量，未知耗时留空，详情沿同一品牌范围读取',async()=>{
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?summary:path.includes('/'+row.task_id+'?')?row:{source_state:'AVAILABLE',items:[row],next_cursor:path.includes('cursor=')?null:'page-two'});
  render(<ReviewCollections scope={scope}/>);
  expect(await screen.findByText('25')).toBeTruthy();
  expect(screen.getByText('12 毫秒')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'下一页'}));
  await waitFor(()=>expect(screen.queryByRole('button',{name:'下一页'})).toBeNull());
  expect(screen.getByText('25')).toBeTruthy();
  expect(vi.mocked(coreRequest).mock.calls.filter(([path])=>path.includes('/summary?')).every(([path])=>!path.includes('cursor='))).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:/查看任务/}));
  expect(await screen.findByRole('region',{name:'复查任务详情'})).toBeTruthy();
});
it('跨品牌记录拒绝展示，读取失败不伪装无数据',async()=>{
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?summary:{source_state:'AVAILABLE',items:[{...row,brand_id:'other'}],next_cursor:null});
  render(<ReviewCollections scope={scope}/>);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('fixture-shop')).toBeNull();
  expect(screen.queryByText('当前范围没有复查任务。')).toBeNull();
});
it('全部品牌不发起缺少范围的读取',()=>{
  render(<ReviewCollections scope={{...scope,brand:''}}/>);
  expect(screen.getByText('请先选择一个品牌查看复查任务。')).toBeTruthy();
  expect(coreRequest).not.toHaveBeenCalled();
});
it('Rituals 的不完整结论、待核对、采集与归档分别统计，详情使用同一应用',async()=>{
  const brand='6fda585d42e1e842fcdc26a34888c3be';
  const application='rituals-price-audit';
  const task={...row,brand_id:brand,application_id:application,operation:'price',state:'INCOMPLETE',outcome:'INCOMPLETE',file_archive:{state:'VERIFIED'}};
  const stats={...summary,total:28,outcomes:{...summary.outcomes,INCOMPLETE:3},collection_complete:24,result_count:24,archive_verified:23};
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?stats:path.includes('/'+task.task_id+'?')?task:{source_state:'AVAILABLE',items:[task],next_cursor:null});
  render(<ReviewCollections scope={{...scope,brand}}/>);
  expect((screen.getByLabelText('复查应用') as HTMLSelectElement).value).toBe(application);
  expect(await screen.findByText('28')).toBeTruthy();
  expect(screen.getByText('核验不完整').nextElementSibling?.textContent).toBe('3');
  expect(screen.getByText('待核对').nextElementSibling?.textContent).toBe('4');
  expect(screen.getByText('采集完整').nextElementSibling?.textContent).toBe('24');
  expect(screen.getByText('归档已核实').nextElementSibling?.textContent).toBe('23');
  fireEvent.click(screen.getByRole('button',{name:/查看任务/}));
  expect((await screen.findByRole('region',{name:'复查任务详情'})).textContent).toContain('归档：已核实');
  expect(vi.mocked(coreRequest).mock.calls.every(([path])=>path.includes('application_id='+application)&&path.includes('brand_id='+brand))).toBe(true);
});
it('Rituals 缺少不完整计数时不把它当作零',async()=>{
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')?summary:{source_state:'NO_DATA',items:[],next_cursor:null});
  render(<ReviewCollections scope={{...scope,application:'rituals-price-audit'}}/>);
  expect(await screen.findByRole('alert')).toBeTruthy();
});

import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import ReviewCollections from './ReviewCollections';
import {coreRequest} from '../api/core';
vi.mock('../api/core',()=>({coreRequest:vi.fn()}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
const scope={brand:'fixture-brand',from:'2026-12-09',to:'2026-12-10'};
const row={task_id:'a'.repeat(32),brand_id:scope.brand,application_id:'p4-bape-price-verification',employee_id:'fixture-employee',state:'COMPLETED',operation:'price_review',shop_id:'fixture-shop',outcome:'FAIL',binding_state:'BOUND',collection:{state:'COMPLETE'},timing:{executionMs:12,deliveryMs:null}};
const summary={source_state:'AVAILABLE',total:25,outcomes:{PASS:20,FAIL:1,UNKNOWN:4},exception_count:1};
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

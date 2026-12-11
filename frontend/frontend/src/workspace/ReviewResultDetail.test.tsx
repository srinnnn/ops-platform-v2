import React from 'react';
import {afterEach,expect,it} from 'vitest';
import {cleanup,fireEvent,render,screen,within} from '@testing-library/react';
import ReviewResultDetail from './ReviewResultDetail';
import {reviewResultFixture} from '../test/reviewResultFixture';
afterEach(cleanup);
it('同一结果显示商品数量、真实差异与重复编号，不丢前导零',()=>{
  render(<ReviewResultDetail result={reviewResultFixture()}/>);
  expect(screen.getByRole('row',{name:'当前清单 3 2 3 2 1 1 1 存在差异'})).toBeTruthy();
  fireEvent.click(screen.getByText('当前清单 · 差异与重复明细'));
  expect(screen.getAllByText('0001').length).toBe(2);
  expect(screen.getByText('累计基准：上期基准 · 基准独立商品 1 · 新增 1')).toBeTruthy();
  expect(screen.getByText('原表有、活动无 · 1')).toBeTruthy();
  expect(screen.getByText('活动有、原表无 · 1')).toBeTruthy();
  expect(screen.queryByText('通过')).toBeNull();
});
it('冲突绑定同一组活动，展示标签和北京时间边界',()=>{
  render(<ReviewResultDetail result={reviewResultFixture()}/>);
  const row=within(screen.getByRole('region',{name:'标签冲突明细'})).getAllByRole('row')[1];
  expect(row.textContent).toContain('合成活动标签');expect(row.textContent).toContain('P1');expect(row.textContent).toContain('P2');
  expect(row.textContent).toContain('10:00:00');expect(row.textContent).toContain('11:00:00');
});
it('截断只是显示范围，保留真实总量，不用已展示数量替代',()=>{
  const result=reviewResultFixture();result.products.truncated=true;result.products.sheets_total=12;
  result.products.sheets[0].missing_in_activity={total:300,items:['0001'],truncated:true};
  render(<ReviewResultDetail result={result}/>);
  expect(screen.getByText('工作表 12 个 · 核对完整')).toBeTruthy();
  expect(screen.getByText('原表有、活动无 · 300')).toBeTruthy();
  expect(screen.getByText('此处仅列出部分明细，完整清单保留在结果包中。')).toBeTruthy();
});
it('不完整结果保留已取得冲突，未知数量不显示零或通过',()=>{
  const result=reviewResultFixture();result.complete=false;result.outcome='UNKNOWN';result.labels.complete=false;
  result.labels.status='UNKNOWN';result.labels.conflicts_total=null;
  render(<ReviewResultDetail result={result}/>);
  expect(screen.getByText('冲突 未知 组 · 完整性待核实')).toBeTruthy();
  expect(screen.getByText('当前已观察到 1 组冲突，完整数量尚未核实。')).toBeTruthy();
  expect(screen.getByRole('status')).toHaveProperty('textContent','本次复查尚不完整，以下为已取得的分项结果，不能作为最终通过结论。');
});
it.each(['NOT_CONNECTED','UNAVAILABLE'] as const)('缺少或不可用结果明确说明，不生成空的通过表：%s',source_state=>{
  render(<ReviewResultDetail result={{source_state,outcome:'UNKNOWN'}}/>);
  expect(screen.getByRole('status')).toBeTruthy();expect(screen.queryByRole('table')).toBeNull();
});

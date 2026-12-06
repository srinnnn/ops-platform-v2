import React from 'react';
import {afterEach, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen, within} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import BrandOperations from './BrandOperations';
import type {DispatchSummaryView} from './DispatchSummary';

const brands = ['a','b','c','d','e','f','g'].map((id) => ({brand_id:id, name:`合成品牌 ${id}`,
  status:id === 'b' ? 'INACTIVE' : 'ACTIVE', access_epoch:1, revision:1}));
const dispatch = (brand_id: string, application_id: string, state: string, count: number) => ({brand_id,application_id,state,count});
const rows = [dispatch('a','daily','EXECUTION_COMPLETED',8), dispatch('a','daily','FAILED',1),
  dispatch('a','review','OUTCOME_UNKNOWN',2), dispatch('b','studio','QUEUED',6), dispatch('c','studio','EXECUTION_COMPLETED',5),
  dispatch('d','daily','QUEUED',4), dispatch('e','studio','EXECUTION_COMPLETED',3), dispatch('f','studio','FAILED',2),
  dispatch('private','private-app','EXECUTION_COMPLETED',50)];
const props: React.ComponentProps<typeof BrandOperations> = {
  brands, summary:{rows,total:81,error:''}, activeBrandCount:6, scopeLabel:'全部品牌',
  businessLink:id => `/admin/cockpit/business?brand_id=${encodeURIComponent(id)}&window=custom`,
  filters:<div><input aria-label="搜索品牌"/><select aria-label="品牌状态"><option>全部</option></select></div>,
};

function page(next = props) {
  return <MemoryRouter><BrandOperations {...next}/></MemoryRouter>;
}

const detailRow = (name: RegExp) => within(screen.getByRole('table',{name:'品牌运营明细'})).getByRole('row',{name});
afterEach(() => {cleanup(); vi.restoreAllMocks();});

it('保留确认版表头和图例，派发结果不填入业务指标', () => {
  render(page());
  const chart = within(screen.getByRole('figure',{name:'品牌任务量对比图'}));
  expect(chart.getByText('任务量')).toBeTruthy();
  expect(chart.getByText('已完成')).toBeTruthy();
  expect(chart.getByText('尚未接入可核验的品牌任务数据。')).toBeTruthy();
  expect(screen.getAllByRole('columnheader').map(cell=>cell.textContent)).toEqual([
    '品牌','状态','任务量','完成率','失败','UNKNOWN','活跃员工','详情',
  ]);
  const cells = within(detailRow(/合成品牌 a/)).getAllByRole('cell').map(cell => cell.textContent);
  expect(cells.slice(0,6)).toEqual(['有效','—','—','—','—','—']);
  expect(within(detailRow(/合成品牌 b/)).getByText('停用')).toBeTruthy();
  expect(screen.getByRole('complementary',{name:'品牌数据说明'}).textContent).toContain('正式启用品牌6');
  expect(screen.getByRole('textbox',{name:'搜索品牌'})).toBeTruthy();
  expect(screen.getByRole('combobox',{name:'品牌状态'})).toBeTruthy();
});

it('筛选、统计读取失败和范围不明均保留正确空态', () => {
  const view = render(page());
  const filtered = {...props, brands:[brands[6]], scopeLabel:'合成品牌 g'};
  const empty: DispatchSummaryView = {rows:[],total:0,error:''};
  view.rerender(page({...filtered, summary:empty}));
  expect(within(detailRow(/合成品牌 g/)).getAllByText('—')).toHaveLength(5);
  expect(screen.queryByRole('row',{name:/合成品牌 a/})).toBeNull();
  view.rerender(page({...filtered, summary:{...props.summary,error:'当前账号无权查看派发。'}}));
  expect(screen.getByRole('alert').textContent).toBe('当前账号无权查看派发。');
  expect(within(detailRow(/合成品牌 g/)).getAllByText('—')).toHaveLength(5);
  expect(screen.getByRole('figure')).toBeTruthy();
  view.rerender(page({...filtered, brands:[], summary:{rows:[],total:null,error:''}, activeBrandCount:null}));
  expect(screen.getByRole('status').textContent).toContain('正在读取');
  expect(screen.getByText('暂无可核实的品牌目录。')).toBeTruthy();
});

it('下钻只显示当前品牌，关闭恢复焦点，品牌退出范围时不保留旧详情', () => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal:{configurable:true,value:function(this: HTMLDialogElement){this.open = true;}},
    close:{configurable:true,value:function(this: HTMLDialogElement){this.open = false;}},
  });
  const view = render(page());
  const button = screen.getByRole('button',{name:'下钻 合成品牌 a'});
  fireEvent.click(button);
  const dialog = within(screen.getByRole('dialog',{name:'品牌详情 · 合成品牌 a'}));
  expect(dialog.getByRole('table',{name:'当前品牌的应用派发状态'})).toBeTruthy();
  expect(dialog.getByText('review')).toBeTruthy();
  expect(dialog.getByText('11').parentElement?.textContent).toBe('平台派发次数 11');
  expect(dialog.queryByText('studio')).toBeNull();
  expect(dialog.queryByText('private-app')).toBeNull();
  expect(dialog.getByRole('link',{name:'查看业务运行 →'}).getAttribute('href')).toBe(props.businessLink('a'));
  expect(dialog.getByRole('link',{name:'进入工作站'}).getAttribute('href')).toBe('/workspace?brand_id=a');
  fireEvent.click(dialog.getByRole('button',{name:'关闭'}));
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  const drawer = screen.getByRole('dialog');
  vi.spyOn(drawer,'getBoundingClientRect').mockReturnValue(new DOMRect(100,0,300,600));
  fireEvent.click(drawer,{clientX:150,clientY:24});
  expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent.click(drawer,{clientX:50,clientY:24});
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  fireEvent(screen.getByRole('dialog'),new Event('cancel',{cancelable:true}));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(button);
  view.rerender(page({...props,brands:brands.slice(1)}));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('review')).toBeNull();
});

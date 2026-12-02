// @vitest-environment jsdom
import React from 'react';
import {expect,it} from 'vitest';
import {fireEvent,render,screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {TaskQueue} from './EmployeeWorkspace';

it('安踏个人任务跟随执行计划数据，支持状态和货号筛选',()=>{
  const plans=['SUCCEEDED','FAILED'].map((status,i)=>({status,id:'plan-'+i,sku:['DEMO-01','MISSING-04'][i],dueAt:'2030-01-01T00:00:00Z'}));
  render(<MemoryRouter><TaskQueue tasks={{status:'outside'}} brand="安踏" plans={plans} planError="" pending={false} input={React.createRef()}/></MemoryRouter>);
  expect(screen.getAllByRole('link')).toHaveLength(2);
  fireEvent.click(screen.getByRole('button',{name:/失败/}));
  expect(screen.queryByText('DEMO-01')).toBeNull();
  expect(screen.getByRole('link').getAttribute('href')).toContain('#plan-plan-1');
  fireEvent.click(screen.getByRole('button',{name:'重置'}));
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'demo-01'}});
  expect(screen.getAllByRole('link')).toHaveLength(1);
  expect(screen.getByText('DEMO-01')).toBeTruthy();
});

it('全部品牌合并个人日报和素材查询，按品牌搜索并保留原任务链接',()=>{
  const reports=[{id:'report-1',brandId:'anf',brandName:'ANF',title:'每日营业报数',state:'FAILED' as const,label:'失败',href:'/workspace/p1?brand_id=anf#report-report-1',external:false,attention:true}];
  render(<MemoryRouter><TaskQueue tasks={{status:'outside'}} brand="全部品牌" plans={[{id:'other',sku:'DEMO-01',dueAt:'2030-01-01T00:00:00Z',status:'SUCCEEDED'}]} reports={reports} planError="" pending={false} input={React.createRef()}/></MemoryRouter>);
  const region=screen.getAllByRole('region',{name:'我的任务'}).at(-1)!;
  const search=region.querySelector('input')!;
  fireEvent.change(search,{target:{value:'ANF'}});
  expect(region.querySelectorAll('a')).toHaveLength(1);
  expect(region.querySelector('a')?.getAttribute('href')).toBe(reports[0].href);
  expect(region.textContent).not.toContain('当前范围暂无已接入');
});

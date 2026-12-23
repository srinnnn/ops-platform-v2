import React from 'react';
import {cleanup,render,screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,expect,it,vi} from 'vitest';
import EmployeeClientDownload from './EmployeeClientDownload';
import {employeeClientManifestPath} from './employeeClientRelease';
import chromeRelease from './chromeRelease.json';

vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'owner'}})}));
afterEach(()=>{cleanup();vi.unstubAllGlobals();});

it('员工下载页只读安装包，不查登记、不要求手动设置',async()=>{
  const fetcher=vi.fn(async()=>new Response(null,{status:404}));
  vi.stubGlobal('fetch',fetcher);
  const {container}=render(<MemoryRouter initialEntries={['/downloads']}><EmployeeClientDownload/></MemoryRouter>);
  await screen.findByText(/安装包尚未发布/);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledWith(employeeClientManifestPath,expect.anything());
  expect(container.textContent).not.toMatch(/登记|重新核对|扩展选项|授权并检查|接单浏览器|Rapido|优惠券/);
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.getByRole('link',{name:'下载 Chrome 插件（ZIP）'}).getAttribute('href')).toBe(chromeRelease.path);
  expect(screen.getByText(/AF 和 HCO 活动复查/).textContent).toContain(chromeRelease.version);
  expect(screen.getByText(chromeRelease.sha256)).toBeTruthy();
  expect(screen.getByText(/BAPE 店铺 22 价格核验/)).toBeTruthy();
  expect(screen.getByText(/Windows 客户端 0.3.1/)).toBeTruthy();
});

it('原浏览器本人确认链接保留，未经本人操作不获取登记列表或提交授权',()=>{
  const fetcher=vi.fn();
  vi.stubGlobal('fetch',fetcher);
  const query='?device_challenge='+'A'.repeat(43)+'&device_name=我的电脑&client=chrome&scheduled_reviews=1';
  render(<MemoryRouter initialEntries={['/downloads'+query]}><EmployeeClientDownload/></MemoryRouter>);
  expect(screen.getByRole('button',{name:'确认连接此电脑'})).toBeTruthy();
  expect(screen.queryByRole('link',{name:/下载/})).toBeNull();
  expect(screen.queryByText(/我的扩展登记|重新核对登记/)).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
});

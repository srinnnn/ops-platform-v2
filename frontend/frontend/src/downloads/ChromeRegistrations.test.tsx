import React from 'react';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,expect,it,vi} from 'vitest';
import EmployeeClientDownload from './EmployeeClientDownload';

vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'owner'}})}));
const device={binding_id:'b'.repeat(32),employee_id:'owner',device_name:'员工电脑',resource_id:'c'.repeat(32),resource_generation:1,
  expires_at:'2099-01-01T01:00:00Z',revoked:false,redeemed:true};
const path='/api/core/v1/me/device-bindings?client=chrome';
afterEach(()=>{cleanup();vi.unstubAllGlobals();});

it('只提供插件下载，显示本人的浏览器登记与原设备解除方式',async()=>{
  const fetcher=vi.fn(async(url:string)=>url===path?Response.json({items:[
    device,{...device,binding_id:'e'.repeat(32),device_name:'原浏览器',client:'chrome',scheduled_reviews:true},
  ]}):new Response(null,{status:404}));
  vi.stubGlobal('fetch',fetcher);
  render(<MemoryRouter initialEntries={['/downloads']}><EmployeeClientDownload/></MemoryRouter>);
  await screen.findByText(/原浏览器（eeeeee）/);
  expect(screen.queryByText(/员工电脑/)).toBeNull();
  expect(screen.getByText(/已登记长期连接/)).toBeTruthy();
  expect(screen.getByText(/原电脑.*解除登记/)).toBeTruthy();
  expect(screen.getByText(/不接收业务任务/)).toBeTruthy();
  expect(screen.getByText(/登记本机.*中台确认页.*确认连接此电脑.*设备已连接/)).toBeTruthy();
  expect(screen.getAllByRole('link',{name:/下载/}).map(item=>item.textContent)).toEqual(['下载 Chrome 插件（ZIP）']);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledWith(path,expect.anything());
});

it('读取登记失败不当成空列表，重新核对后可读回解除结果',async()=>{
  let calls=0;
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
    if(url!==path)return new Response(null,{status:404});
    if(++calls===1)throw Error('offline');
    return Response.json({items:[]});
  }));
  render(<MemoryRouter initialEntries={['/downloads']}><EmployeeClientDownload/></MemoryRouter>);
  await screen.findByText('暂时无法读取登记，请重新核对。');
  expect(screen.queryByText('暂无有效的 Chrome 扩展登记。')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'重新核对登记'}));
  await screen.findByText('暂无有效的 Chrome 扩展登记。');
  expect(calls).toBe(2);
});

import React from 'react';
import {cleanup,render,screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,expect,it,vi} from 'vitest';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import EmployeeClientDownload from './EmployeeClientDownload';
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'owner'}})}));
const device={binding_id:'b'.repeat(32),employee_id:'owner',device_name:'我的电脑',resource_id:'c'.repeat(32),resource_generation:1,
 expires_at:'2099-01-01T01:00:00Z',revoked:false,redeemed:true};
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it('下载及设备确认样式只有一个归属，工作站样式不会再次覆盖它',()=>{
 const root=join(process.cwd(),'src');
 const owners=readdirSync(root,{recursive:true}).filter((path):path is string=>typeof path==='string').filter(path=>path.endsWith('.css')&&readFileSync(join(root,path),'utf8').includes('.dw-client-download')).map(path=>path.replaceAll('\\','/'));
 expect(owners).toEqual(['layout/digital-workspace.css']);
});
it('管理页仅展示本人有效的扩展登记，不声明未适配品牌可执行',async()=>{
 const fetcher=vi.fn(async()=>Response.json({items:[device,{...device,binding_id:'e'.repeat(32),device_name:'原电脑',client:'chrome',scheduled_reviews:true}]}));
 vi.stubGlobal('fetch',fetcher);
 render(<MemoryRouter><EmployeeClientDownload/></MemoryRouter>);
 await screen.findByText(/原电脑（eeeeee）/);
 expect(screen.queryByText(/我的电脑/)).toBeNull();
 expect(screen.getByText(/已登记定时复查/)).toBeTruthy();
 expect(screen.getByText(/创建复查时核对这台电脑可接单的品牌/)).toBeTruthy();
 expect(screen.queryByText(/暂无可自动接单的品牌/)).toBeNull();
 expect(fetcher).toHaveBeenCalledWith('/api/core/v1/me/device-bindings?client=chrome',expect.anything());
 expect(screen.queryByRole('link',{name:/Windows/})).toBeNull();
});
it('读取失败保留核对入口，不当成无登记',async()=>{
 vi.stubGlobal('fetch',vi.fn(async()=>{throw Error('offline');}));
 render(<MemoryRouter><EmployeeClientDownload/></MemoryRouter>);
 expect(await screen.findByRole('alert')).toHaveProperty('textContent','暂时无法读取登记，请重新核对。');
 expect(screen.queryByText('暂无有效的 Chrome 扩展登记。')).toBeNull();
});

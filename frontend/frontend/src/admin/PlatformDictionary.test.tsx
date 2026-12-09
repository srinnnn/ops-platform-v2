import React from 'react';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {MemoryRouter,Routes,Route} from 'react-router-dom';
import {ApiError,coreRequest,coreAll,type CoreEmployee} from '../api/core';
import PlatformDictionary from './PlatformDictionary';
import StationCockpit from './StationCockpit';
import {adminTools} from './adminNavigation';

vi.mock('../api/core',async load=>({...await load<typeof import('../api/core')>(),coreRequest:vi.fn(),coreAll:vi.fn()}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({refresh:vi.fn()})}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
const empty={platform_id:'tencent-youshu',platform_name:'腾讯有数',catalog_version:'v1',versions:['v1'],catalog_sha256:'a'.repeat(64),status:'awaiting_source',sources:[],datasets:[]};
// 合成契约测试资料，不代表腾讯正式字段。
const full={...empty,status:'verified',datasets:[{id:'synthetic',name:'合成数据集',description:'合成契约测试',grain:'合成记录',source_url:'https://example.com',fields:[{key:'synthetic_id',name:'合成标识',definition:'仅限测试',data_type:'string',unit:'',source_url:'https://example.com'}]}]};
it('未核实目录明确提示，没有演示字段或品牌请求',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(empty);render(<PlatformDictionary/>);
  expect(await screen.findByText('正式数据集字段资料尚待核实，当前没有可发布的字段。')).toBeTruthy();
  expect(coreAll).not.toHaveBeenCalled();
  expect(vi.mocked(coreRequest).mock.calls.every(([url])=>url==='/admin/platform-dictionary?platform=tencent-youshu')).toBe(true);
  expect(screen.queryByRole('combobox',{name:'品牌范围'})).toBeNull();
});
it('数据集、搜索与字段详情同步，搜索后旧详情不残留',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(full);render(<PlatformDictionary/>);
  fireEvent.click(await screen.findByText('合成标识 · synthetic_id'));
  expect(screen.getByText('仅限测试')).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'不存在'}});
  expect(screen.queryByText('仅限测试')).toBeNull();
  expect(screen.getByText('没有匹配的字段。')).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox',{name:'数据集'}),{target:{value:'synthetic'}});
  expect(screen.getByRole('searchbox').getAttribute('value')).toBe('');
  expect(screen.getByText('合成标识 · synthetic_id').parentElement?.hasAttribute('open')).toBe(false);
});
it('失败和权限拒绝不冒充空目录，支持手动恢复',async()=>{
  vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(403,'PERMISSION_DENIED')).mockResolvedValueOnce(empty);
  render(<PlatformDictionary/>);expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('正式数据集字段资料尚待核实，当前没有可发布的字段。')).toBeNull();
  fireEvent.click(screen.getByText('重新读取'));
  await screen.findByText('正式数据集字段资料尚待核实，当前没有可发布的字段。');
});
it('管理员字典入口不继承品牌条件，普通员工被页面拒绝',async()=>{
  const link=adminTools(new URLSearchParams('brand_id=secret&window=7d')).find(item=>item.label==='数据字典');
  expect(link?.path).toBe('/admin/cockpit/dictionary');
  render(<MemoryRouter><StationCockpit user={{employee_id:'employee',is_superadmin:false} as CoreEmployee}/></MemoryRouter>);
  expect(screen.getByRole('alert').textContent).toContain('无系统管理权限');
  await waitFor(()=>expect(coreRequest).not.toHaveBeenCalled());
});

it('现有管理员路由即使带旧品牌条件也直接读取平台目录，不加载品牌',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(empty);
  render(<MemoryRouter initialEntries={['/admin/cockpit/dictionary?brand_id=old']}><Routes><Route path="/admin/cockpit/:section" element={<StationCockpit user={{employee_id:'admin',name:'管理员',is_superadmin:true} as CoreEmployee}/>}/></Routes></MemoryRouter>);
  await screen.findByText('正式数据集字段资料尚待核实，当前没有可发布的字段。');
  expect(coreAll).not.toHaveBeenCalled();
  expect(screen.queryByRole('combobox',{name:'品牌范围'})).toBeNull();
  expect(document.title).toBe('数据字典 · 管理中心');
});

it('切换历史版本清空旧字段，较晚返回的旧请求不能覆盖新版本',async()=>{
  let resolveOld:(value:typeof full)=>void=()=>{};
  const pending=new Promise<typeof full>(resolve=>{resolveOld=resolve;});
  vi.mocked(coreRequest).mockResolvedValueOnce({...full,versions:['v1','v0']}).mockReturnValueOnce(pending).mockResolvedValueOnce({...full,catalog_version:'v1',versions:['v1','v0']});
  render(<PlatformDictionary/>);await screen.findByText('合成标识 · synthetic_id');
  fireEvent.change(screen.getByRole('combobox',{name:'版本'}),{target:{value:'v0'}});
  expect(screen.queryByText('合成标识 · synthetic_id')).toBeNull();
  fireEvent.change(screen.getByRole('combobox',{name:'版本'}),{target:{value:'v1'}});
  await screen.findByText('合成标识 · synthetic_id');
  resolveOld({...full,catalog_version:'v0',versions:['v1','v0'],datasets:[]});
  await waitFor(()=>expect(screen.getByText('版本 v1')).toBeTruthy());
  expect(vi.mocked(coreRequest).mock.calls[1][0]).toContain('version=v0');
});

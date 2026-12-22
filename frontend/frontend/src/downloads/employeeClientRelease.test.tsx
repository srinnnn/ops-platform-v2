import React from 'react';
import chromeRelease from './chromeRelease.json';
import {cleanup,render,screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,expect,it,vi} from 'vitest';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {readEmployeeClientRelease,employeeClientManifestPath} from './employeeClientRelease';
import EmployeeClientDownload from './EmployeeClientDownload';
const pin=vi.hoisted(()=>({installer_sha256:'c'.repeat(64),source_commit:'d'.repeat(40),installer_bytes:47_657_488}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:null})}));
vi.mock('./employeeClientReleases.json',()=>({default:{'0.3.1':pin}}));
const sha=pin.installer_sha256,release={...pin,version:'0.3.1',platform:'windows-x64',mode:'NATIVE_REVIEW_DUAL_RUNTIME_CANDIDATE',signed:false,installer_path:'/assets/employee-client/0.3.1/OpsEmployeeAgentSetup-0.3.1-'+sha.slice(0,12)+'.exe'};
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it('下载及设备确认样式只有一个归属，工作站样式不会再次覆盖它',()=>{
 const root=join(process.cwd(),'src');
 const owners=readdirSync(root,{recursive:true}).filter((path):path is string=>typeof path==='string').filter(path=>path.endsWith('.css')&&readFileSync(join(root,path),'utf8').includes('.dw-client-download')).map(path=>path.replaceAll('\\','/'));
 expect(owners).toEqual(['layout/digital-workspace.css']);
});
function response(value:unknown){vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,status:200,json:async()=>value})));}
it('只有固定版本、路径及校验值的manifest才提供下载，不声称已经连接',async()=>{
 response(release);render(<MemoryRouter><EmployeeClientDownload/></MemoryRouter>);
 const link=await screen.findByRole('link',{name:'下载 Windows 客户端'});expect(link.getAttribute('href')).toBe(release.installer_path);expect(link.hasAttribute('download')).toBe(true);
 expect(screen.getByText(sha)).toBeTruthy();expect(screen.queryByText('已连接上海 SIT')).toBeNull();
 expect(screen.getByText(/0\.3\.1 · 47\.66 MB/)).toBeTruthy();
 expect(screen.queryByText(/0[.]3[.]0/)).toBeNull();
 expect(fetch).toHaveBeenCalledWith(employeeClientManifestPath,expect.objectContaining({redirect:'error',cache:'no-store'}));
});
it('只请求 0.3.1，404 不提供链接',async()=>{
 vi.stubGlobal('fetch',vi.fn(async()=>({ok:false,status:404})));
 render(<MemoryRouter><EmployeeClientDownload/></MemoryRouter>);
 expect(await screen.findByText(/安装包尚未发布/)).toBeTruthy();
 expect(fetch).toHaveBeenCalledTimes(1);
 expect(fetch).toHaveBeenCalledWith('/assets/employee-client/0.3.1/manifest.json',expect.anything());
 expect(screen.queryByRole('link',{name:'下载 Windows 客户端'})).toBeNull();
});
it.each([{source_commit:'b'.repeat(40)},{installer_bytes:release.installer_bytes+1},
 {installer_sha256:sha.slice(0,12)+'f'.repeat(52)},
 {version:'0.3.0',installer_path:release.installer_path.replaceAll('0.3.1','0.3.0')}])('即使格式合法也拒绝替换制品或冒用来源',async change=>{
 response({...release,...change});
 await expect(readEmployeeClientRelease(new AbortController().signal)).rejects.toThrow();
});
it('缺少 0.3.1 来源时，即使服务器返回安装清单也不提供下载或尝试旧包',async()=>{
 vi.resetModules();
 vi.doMock('./employeeClientReleases.json',()=>({default:{'0.3.1':null,'0.3.0':pin}}));
 try{
  const reader=await import('./employeeClientRelease');
  expect(reader.employeeClientManifestPath).toBe('/assets/employee-client/0.3.1/manifest.json');
  response(release);
  await expect(reader.readEmployeeClientRelease(new AbortController().signal)).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
 }finally{vi.doUnmock('./employeeClientReleases.json');vi.resetModules();}
});
it.each([{installer_path:'https://evil.invalid/setup.exe'},{installer_sha256:'bad'},{source_commit:'bad'},{version:'0.1.0-dev'},{mode:'SIMULATION_ONLY'},{signed:true},{installer_bytes:0},{installer_bytes:60_000_000},{installer_bytes:60_000_001},{version:'0.2.0'},{mode:'SIT_BASE_CONNECTION_CANDIDATE'},{extra:'unexpected'}])('非法或旧模拟包不提供下载',async change=>{
 response({...release,...change});await expect(readEmployeeClientRelease(new AbortController().signal)).rejects.toThrow();
});
it('只有真实404才显示未发布，网络失败不会伪装成未发布',async()=>{
 vi.stubGlobal('fetch',vi.fn(async()=>{throw new Error('synthetic-offline');}));render(<MemoryRouter><EmployeeClientDownload/></MemoryRouter>);
 expect(await screen.findByRole('alert')).toHaveProperty('textContent','暂时无法读取安装包信息，请刷新后重试。');
 expect(screen.queryByText('上海 SIT 安装包尚未发布，暂不能下载。')).toBeNull();expect(screen.queryByRole('link',{name:'下载 Windows 客户端'})).toBeNull();
 expect(screen.getByRole('link',{name:'下载 Chrome 插件（ZIP）'}).getAttribute('href')).toBe(chromeRelease.path);
});

it('Chrome 插件下载链接与发布包版本和文件摘要一致',()=>{
 expect(chromeRelease.path).toBe(`/assets/review-extension/Review-SIT-${chromeRelease.version}-${chromeRelease.sha256.slice(0,12)}.zip`);
 const archive=readFileSync(join(process.cwd(),'public',chromeRelease.path));
 expect(createHash('sha256').update(archive).digest('hex')).toBe(chromeRelease.sha256);
});

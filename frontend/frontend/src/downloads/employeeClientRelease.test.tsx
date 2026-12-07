import React from 'react';
import {cleanup,render,screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,expect,it,vi} from 'vitest';
import {readEmployeeClientRelease,employeeClientManifestPath} from './employeeClientRelease';
import EmployeeClientDownload from './EmployeeClientDownload';
const sha='a'.repeat(64),release={version:'0.2.0',platform:'windows-x64',mode:'SIT_BASE_CONNECTION_CANDIDATE',signed:false,source_commit:'b'.repeat(40),installer_path:'/assets/employee-client/0.2.0/OpsEmployeeAgentSetup-0.2.0-'+sha.slice(0,12)+'.exe',installer_sha256:sha,installer_bytes:69552839};
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
function response(value:unknown){vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,status:200,json:async()=>value})));}
it('只有固定版本、路径及校验值的manifest才提供下载，不声称已经连接',async()=>{
 response(release);render(<MemoryRouter><EmployeeClientDownload/></MemoryRouter>);
 const link=await screen.findByRole('link',{name:'下载 Windows 客户端'});expect(link.getAttribute('href')).toBe(release.installer_path);expect(link.hasAttribute('download')).toBe(true);
 expect(screen.getByText(sha)).toBeTruthy();expect(screen.queryByText('已连接上海 SIT')).toBeNull();
 expect(fetch).toHaveBeenCalledWith(employeeClientManifestPath,expect.objectContaining({redirect:'error',cache:'no-store'}));
});
it.each([{installer_path:'https://evil.invalid/setup.exe'},{installer_sha256:'bad'},{source_commit:'bad'},{version:'0.1.0-dev'},{mode:'SIMULATION_ONLY'},{signed:true},{installer_bytes:0},{extra:'unexpected'}])('非法或旧模拟包不提供下载',async change=>{
 response({...release,...change});await expect(readEmployeeClientRelease(new AbortController().signal)).rejects.toThrow();
});
it('只有真实404才显示未发布，网络失败不会伪装成未发布',async()=>{
 vi.stubGlobal('fetch',vi.fn(async()=>{throw new Error('synthetic-offline');}));render(<MemoryRouter><EmployeeClientDownload/></MemoryRouter>);
 expect(await screen.findByRole('alert')).toHaveProperty('textContent','暂时无法读取安装包信息，请刷新后重试。');
 expect(screen.queryByText('上海 SIT 安装包尚未发布，暂不能下载。')).toBeNull();expect(screen.queryByRole('link')).toBeNull();
});

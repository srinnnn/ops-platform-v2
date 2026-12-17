import {afterEach,expect,it,vi} from 'vitest';
import {readEmployeeClientRelease} from './employeeClientRelease';
const sha='a'.repeat(64),release={version:'0.3.0',platform:'windows-x64',mode:'NATIVE_REVIEW_DUAL_RUNTIME_CANDIDATE',signed:false,source_commit:'b'.repeat(40),installer_path:'/assets/employee-client/0.3.0/OpsEmployeeAgentSetup-0.3.0-'+sha.slice(0,12)+'.exe',installer_sha256:sha,installer_bytes:59_000_000};
afterEach(()=>vi.unstubAllGlobals());
function response(value:unknown){vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,status:200,json:async()=>value})));}
it('历史安装包清单仍可核验',async()=>{
 response(release);
 expect(await readEmployeeClientRelease(new AbortController().signal)).toEqual(release);
});
it.each([{installer_path:'https://evil.invalid/setup.exe'},{installer_sha256:'bad'},{source_commit:'bad'},{version:'0.1.0-dev'},{mode:'SIMULATION_ONLY'},{signed:true},{installer_bytes:0},{installer_bytes:60_000_000},{installer_bytes:60_000_001},{version:'0.2.0'},{mode:'SIT_BASE_CONNECTION_CANDIDATE'},{extra:'unexpected'}])('非法或旧模拟包不提供下载',async change=>{
 response({...release,...change});await expect(readEmployeeClientRelease(new AbortController().signal)).rejects.toThrow();
});
it('历史清单网络失败不伪装成未发布',async()=>{
 vi.stubGlobal('fetch',vi.fn(async()=>{throw new Error('synthetic-offline');}));
 await expect(readEmployeeClientRelease(new AbortController().signal)).rejects.toThrow();
});

import React from 'react';
import chromeRelease from './chromeRelease.json';
import {cleanup,render,screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,expect,it,vi} from 'vitest';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import EmployeeClientDownload from './EmployeeClientDownload';

vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:null})}));
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it('下载及设备确认样式只有一个归属，工作站样式不会再次覆盖它',()=>{
 const root=join(process.cwd(),'src');
 const owners=readdirSync(root,{recursive:true}).filter((path):path is string=>typeof path==='string').filter(path=>path.endsWith('.css')&&readFileSync(join(root,path),'utf8').includes('.dw-client-download')).map(path=>path.replaceAll('\\','/'));
 expect(owners).toEqual(['layout/digital-workspace.css']);
});
it('公共入口只提供受控的同源浏览器插件，不请求桌面安装包',()=>{
 const request=vi.fn();vi.stubGlobal('fetch',request);
 render(<MemoryRouter><EmployeeClientDownload/></MemoryRouter>);
 const links=screen.getAllByRole('link',{name:/下载/});
 expect(links).toHaveLength(1);
 expect(links[0].getAttribute('href')).toBe(chromeRelease.path);
 expect(links[0].hasAttribute('download')).toBe(true);
 expect(screen.getByText(chromeRelease.sha256)).toBeTruthy();
 expect(screen.queryByText('已连接上海 SIT')).toBeNull();
 expect(request).not.toHaveBeenCalled();
});
it('Chrome 插件下载链接与发布包版本和文件摘要一致',()=>{
 expect(chromeRelease.path).toBe(`/assets/review-extension/Review-SIT-${chromeRelease.version}-${chromeRelease.sha256.slice(0,12)}.zip`);
 const archive=readFileSync(join(process.cwd(),'public',chromeRelease.path));
 expect(createHash('sha256').update(archive).digest('hex')).toBe(chromeRelease.sha256);
});

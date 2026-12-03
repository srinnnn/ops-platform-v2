// @vitest-environment jsdom
import React from 'react';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,beforeEach,it,expect,vi} from 'vitest';
import App from './App.tsx';
beforeEach(()=>vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockReturnValue(null));
afterEach(()=>{cleanup();sessionStorage.clear();vi.unstubAllGlobals();window.history.replaceState({},'', '/');});
function backend(admin=false){
 const fetch=vi.fn(async(url)=>{
 const body=url.endsWith('/me')?{employee_id:'synthetic-employee',name:'合成员工',status:'ACTIVE',revision:1,is_superadmin:admin}:
 url.includes('/me/permissions')?{employee_id:'synthetic-employee',brand_id:'alpha',permissions:[{module_id:'P1',application_id:'daily',action:'view'}],authorization_revision:2}:
 url.includes('/applications?')?{items:[{application_id:'daily',name:'日报',module_id:'P1',actions:['view'],active:true,revision:1}],next_cursor:null}:
 new URL(url,window.location.origin).searchParams.get('q')==='其他品牌'?{items:[],next_cursor:null}:
 {items:[{brand_id:'alpha',name:'合成品牌',status:'ACTIVE',access_epoch:1,revision:1}],next_cursor:null};
 return new Response(JSON.stringify(body),{headers:{'Content-Type':'application/json'}});
 });vi.stubGlobal('fetch',fetch);return fetch;
}
it('历史应用深链返回当前员工获授权的模块清单',async()=>{
 const request=backend();
 window.history.replaceState({},'', '/brands/alpha/applications/daily?task_id=task42');
 render(<App/>);
 await waitFor(()=>expect(location.pathname).toBe('/workspace/p1'));
 expect(new URLSearchParams(location.search).get('brand_id')).toBe('alpha');
 expect(screen.queryByRole('searchbox',{name:'搜索品牌'})).toBeNull();
 expect(document.querySelector('iframe')).toBeNull();
 expect(request.mock.calls.some(([url])=>url.includes('/api/p1/') || url.includes('/api/p4/'))).toBe(false);
});

it('sends the retired signed-in welcome page to the employee station',async()=>{
 backend();window.history.replaceState({},'', '/welcome');render(<App/>);
 await screen.findByRole('link',{name:'员工数字工作站'});
 expect(window.location.pathname).toBe('/workspace');
});

it('blocks direct administrative navigation for ordinary employees',async()=>{
 const fetch=backend();window.history.replaceState({},'', '/admin/employees');render(<App/>);
 expect(await screen.findByText('当前员工无系统管理权限。')).toBeTruthy();
 expect(fetch.mock.calls.some(([url])=>url.endsWith('/employees'))).toBe(false);
});

it('管理员明细沿用管理中心侧栏并能进入其他实际操作页',async()=>{
 backend(true);window.history.replaceState({},'', '/admin/employees');render(<App/>);
 await screen.findByRole('navigation',{name:'员工管理功能'});
 expect(screen.getByRole('link',{name:'员工管理'}).getAttribute('aria-current')).toBe('page');
 expect(document.querySelector('.space-shell')).toBeNull();
 fireEvent.click(screen.getByRole('link',{name:'品牌管理'}));
 expect(await screen.findByRole('heading',{name:'品牌管理',level:1})).toBeTruthy();
 expect(window.location.pathname).toBe('/admin/brands');
 expect(screen.getByRole('link',{name:'品牌管理'}).getAttribute('aria-current')).toBe('page');
});

it.each([
 ['audit','security','安全与审核','审计记录'],['statistics','security','安全与审核','使用统计'],
 ['employees','employees','员工管理','员工账号'],['roles','employees','员工管理','角色模板'],['grants','employees','员工管理','员工授权'],
])('旧管理书签 %s 进入新版对应栏目',async(old,area,title,tab)=>{
  backend(true);window.history.replaceState({},'', '/admin/'+old);render(<App/>);
  await screen.findByRole('heading',{name:title,level:1});
  expect(location.pathname).toBe('/admin/cockpit/'+area);
  expect(screen.getByRole('link',{name:tab}).getAttribute('aria-current')).toBe('page');
  expect(document.querySelectorAll('.digital-admin')).toHaveLength(1);
  expect(screen.queryByText('操作与审计')).toBeNull();
  expect(screen.queryByText('员工与授权')).toBeNull();
});

it('管理员从新版菜单切换审核和员工授权',async()=>{
  backend(true);window.history.replaceState({},'', '/admin/cockpit');render(<App/>);
  fireEvent.click(await screen.findByRole('link',{name:'安全与审核'}));
  await screen.findByRole('heading',{name:'安全与审核',level:1});
  fireEvent.click(screen.getByRole('link',{name:'员工管理'}));
  fireEvent.click(await screen.findByRole('link',{name:'员工授权'}));
  expect(location.pathname+location.search).toBe('/admin/cockpit/employees?tab=grants');
  expect(screen.getByRole('link',{name:'员工授权'}).getAttribute('aria-current')).toBe('page');
});

it.each(['/admin/assets','/admin/cockpit/system'])('原占位页 %s 回到管理总览',async url=>{
 backend(true);window.history.replaceState({},'',url);render(<App/>);
 await screen.findByRole('heading',{name:'综合驾驶舱',level:1});
 expect(location.pathname).toBe('/admin/cockpit');
 expect(screen.getByRole('link',{name:'文件访问'}).getAttribute('href')).toBe('/admin/files');
 expect(screen.queryByRole('link',{name:'系统监控'})).toBeNull();
});

it('ignores arbitrary prototype return URLs',async()=>{
 backend();window.history.replaceState({},'', '/?return_brand=alpha&return_app=https://example.invalid');render(<App/>);
 await screen.findByRole('heading',{name:'今天，把重要的工作交给系统。'});
 expect(window.location.pathname).toBe('/workspace');
});

it('refreshes the authenticated identity after the administrator demotes themself', async () => {
 const employee = {employee_id:'synthetic-employee',name:'合成员工',status:'ACTIVE',revision:1,is_superadmin:true};
 const demoted = {...employee,revision:2,is_superadmin:false};
 let current = employee;
 const fetch = vi.fn(async (url, options) => {
   if (url.endsWith('/superadmin') && options?.method === 'PUT') {
     current = demoted;
     return new Response(JSON.stringify(demoted));
   }
   if (url.endsWith('/me')) return new Response(JSON.stringify(current));
   if (url.endsWith('/employees')) {
     if (!current.is_superadmin) return new Response(JSON.stringify({error:{code:'PERMISSION_DENIED'}}),{status:403});
     return new Response(JSON.stringify({items:[employee],next_cursor:null}));
   }
   return new Response(JSON.stringify({items:[],next_cursor:null}));
 });
 vi.stubGlobal('fetch',fetch);
 window.history.replaceState({},'', '/admin/employees');
 render(<App/>);
 expect(await screen.findByRole('navigation',{name:'员工管理功能'})).toBeTruthy();
 fireEvent.click(await screen.findByRole('button',{name:'编辑 合成员工'}));
 fireEvent.change(screen.getByLabelText('变更原因'),{target:{value:'合成权限交接'}});
 fireEvent.click(screen.getByRole('checkbox',{name:'超级管理员权限'}));
 fireEvent.click(screen.getByRole('button',{name:'确认变更管理员权限'}));
 expect(await screen.findByText('当前员工无系统管理权限。')).toBeTruthy();
 expect(screen.queryByRole('navigation',{name:'员工管理功能'})).toBeNull();
 expect(screen.queryByRole('button',{name:'编辑 合成员工'})).toBeNull();
 const putIndex = fetch.mock.calls.findIndex(([,options]) => options?.method === 'PUT');
 expect(putIndex).toBeGreaterThanOrEqual(0);
 expect(fetch.mock.calls.slice(putIndex + 1).every(([url]) => url.endsWith('/me'))).toBe(true);
 expect(sessionStorage.length).toBe(0);
});


it('历史设备授权链接不会启动采集或签发任务凭据',async()=>{
 const request=backend();
 window.history.replaceState({},'', '/p4/connect#brand_id=alpha&application_id=p4-anf-hco-review&task_id=task&code_challenge='+'A'.repeat(43));
 render(<App/>);
 await screen.findByRole('link',{name:'员工数字工作站'});
 await waitFor(()=>expect(location.pathname).toMatch(/^\/workspace(?:\/|$)/));
 expect(location.hash).toBe('');
 expect(request.mock.calls.some(([url])=>url.includes('/my-review-session-grants'))).toBe(false);
});

it.each([
  [false, '/workspace', '今天，把重要的工作交给系统。', ['工作总览','数据工作台','素材工作台','配置工作台','复查工作台','执行记录','数据字典','使用反馈']],
  [true, '/admin/cockpit', '综合驾驶舱', ['综合驾驶舱','效率分析','品牌运营','数据字典','业务运行','员工反馈','安全与审核','员工管理','品牌管理','应用目录','文件访问','自动化资源','受控数仓']],
])('按岗位进入数字工作站且只显示一套导航（超管=%s）', async (admin, path, title, links) => {
  backend(admin);
  render(<App/>);
  await screen.findByRole('heading',{name:title,level:1});
  expect(location.pathname).toBe(path);
  expect(Array.from(document.querySelectorAll('.dw-nav a'),link=>link.getAttribute('aria-label'))).toEqual(links);
  if(admin)expect(screen.getByRole('link',{name:'数据字典'}).getAttribute('href')).toContain('/admin/cockpit/dictionary');
  expect(document.querySelector('.space-shell')).toBeNull();
  const picker = screen.getByRole('combobox',{name:'品牌范围'});
  await screen.findByRole('option',{name:'合成品牌'});
  fireEvent.change(picker,{target:{value:'alpha'}});
  const link = screen.getByRole('link',{name:admin?'品牌运营':'数据工作台'});
  fireEvent.click(link);
  await screen.findByRole('heading',{name:admin?'品牌运营分析':'数据工作台',level:1});
  expect(new URLSearchParams(location.search).get('brand_id')).toBe('alpha');
  expect(screen.getByRole('link',{name:admin?'品牌运营':'数据工作台'}).getAttribute('aria-current')).toBe('page');
});

it.each(['', '/business', '/brands'])('驾驶舱正常入口 %s 读取当天的任务统计', async section => {
  const request = backend(true);
  window.history.replaceState({}, '', '/admin/cockpit' + section + '?window=today');
  render(<App/>);
  await screen.findByRole('region', {name:'今日任务快照'});
  await waitFor(()=>expect(request.mock.calls.some(([url]) => url.endsWith('/statistics/task-summary'))).toBe(true));
});

it('普通员工直达驾驶舱子页时无管理数据读取',async()=>{
  const request=backend();
  window.history.replaceState({},'', '/admin/cockpit/security');
  render(<App/>);
  await screen.findByRole('alert');
  expect(document.querySelector('.digital-admin')).toBeNull();
  expect(request.mock.calls.some(([url])=>url.includes('/admin/') || url.includes('/statistics/'))).toBe(false);
});

it.each(['/workspace/p1','/workspace/p4'])('员工模块 %s 不挂载旧任务页面，也不请求 Functions',async entry=>{
 const request=backend();
 window.history.replaceState({},'',entry+'?brand_id=alpha&task_id=old-run');
 render(<App/>);
 await screen.findByRole('heading',{name:entry.endsWith('p1')?'数据工作台':'复查工作台'});
 await waitFor(()=>expect(request.mock.calls.some(([url])=>url.includes('/me/permissions'))).toBe(true));
 expect(document.querySelector('iframe')).toBeNull();
 expect(screen.queryByRole('link',{name:/安装工具|品牌工作台|品牌工具集/})).toBeNull();
 expect(request.mock.calls.some(([url])=>/\/api\/(p[1-4]|functions)\//.test(url))).toBe(false);
});

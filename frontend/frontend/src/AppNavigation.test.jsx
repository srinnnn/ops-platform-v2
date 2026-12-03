// @vitest-environment jsdom
import React from 'react';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,beforeEach,it,expect,vi} from 'vitest';
import App from './App.tsx';
import { pendingPilotLoginPath, rememberPilotLogin } from './workspace/pilotHandoff';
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
it('keeps legacy navigation and checks Core authorization after filtering the brand directory',async()=>{
 const fetch=backend();window.history.replaceState({},'', '/#/workbench');
 render(<App/>);
 await screen.findByRole('button',{name:'选择品牌：合成品牌'});
 const search = screen.getByRole('searchbox',{name:'搜索品牌'});
 fireEvent.change(search,{target:{value:'其他品牌'}});
 expect(await screen.findByText('没找到匹配的品牌，试试其他关键词。')).toBeTruthy();
 fireEvent.change(search,{target:{value:'合成'}});
 fireEvent.click(await screen.findByRole('button',{name:'选择品牌：合成品牌'}));
 fireEvent.click(await screen.findByRole('button',{name:'查看应用入口'}));
 expect(await screen.findByText(/此应用尚未接入业务后端/)).toBeTruthy();
 expect(screen.queryByRole('button',{name:'管理中台'})).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'宝尊RSC一组，返回首页'}));
 expect(await screen.findByRole('heading',{name:'品牌运营中台'})).toBeTruthy();
 expect(screen.queryByRole('button',{name:'品牌工具集'})).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:/进入工作台/}));
 expect(await screen.findByRole('heading',{name:'品牌工作台'})).toBeTruthy();
 expect(window.location.pathname).toBe('/brands/alpha');
 expect(screen.getByRole('searchbox',{name:'搜索品牌'}).value).toBe('合成');
 expect(fetch.mock.calls.every(([url])=>!url.includes('/dashboard')&&!url.includes('/projects')&&!url.includes('/service-links'))).toBe(true);
 expect(fetch.mock.calls.some(([url])=>url.startsWith('/api/core/v1/brands?q='))).toBe(true);
 expect(fetch.mock.calls.some(([url])=>url.startsWith('/api/core/v1/admin/brands'))).toBe(false);
});

it.each([false,true])('shows all 26 public orbit logos on the signed-in welcome route (admin=%s)',async admin=>{
 const request=backend(admin);
 window.history.replaceState({},'', '/welcome');
 render(<App/>);
 await screen.findByRole('button',{name:/进入工作台/});
 const orbit=screen.getByRole('list',{name:'星场品牌'});
 expect(orbit.querySelectorAll('li svg image[href]')).toHaveLength(26);
 expect(new Set([...orbit.children].map(item=>item.getAttribute('aria-label'))).size).toBe(26);
 expect(request.mock.calls.some(([url])=>url.includes('/brands'))).toBe(false);
});
it('blocks direct administrative navigation for ordinary employees',async()=>{
 const fetch=backend();window.history.replaceState({},'', '/admin/employees');render(<App/>);
 expect(await screen.findByText('当前员工无系统管理权限。')).toBeTruthy();
 expect(fetch.mock.calls.some(([url])=>url.endsWith('/employees'))).toBe(false);
});

it('shows the current administration group on direct entry and preserves navigation when the sidebar toggles',async()=>{
 backend(true);window.history.replaceState({},'', '/admin/employees');render(<App/>);
 const menu=await screen.findByRole('navigation',{name:'管理工作区'});
 const employees=screen.getByRole('link',{name:'员工管理'});
 expect(employees.closest('details').open).toBe(true);
 expect(employees.getAttribute('aria-current')).toBe('page');
 fireEvent.click(screen.getByRole('button',{name:'收起管理菜单'}));
 expect(menu.hidden).toBe(true);
 fireEvent.click(screen.getByRole('button',{name:'展开管理菜单'}));
 fireEvent.click(screen.getByText('品牌与项目'));
 fireEvent.click(screen.getByRole('link',{name:'品牌管理'}));
 expect(await screen.findByRole('heading',{name:'品牌管理',level:1})).toBeTruthy();
 expect(window.location.pathname).toBe('/admin/brands');
 expect(screen.getByRole('link',{name:'品牌管理'}).getAttribute('aria-current')).toBe('page');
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
 expect(await screen.findByRole('button',{name:'管理中台'})).toBeTruthy();
 fireEvent.click(await screen.findByRole('button',{name:'编辑 合成员工'}));
 fireEvent.change(screen.getByLabelText('变更原因'),{target:{value:'合成权限交接'}});
 fireEvent.click(screen.getByRole('checkbox',{name:'超级管理员权限'}));
 fireEvent.click(screen.getByRole('button',{name:'确认变更管理员权限'}));
 expect(await screen.findByText('当前员工无系统管理权限。')).toBeTruthy();
 expect(screen.queryByRole('button',{name:'管理中台'})).toBeNull();
 const putIndex = fetch.mock.calls.findIndex(([,options]) => options?.method === 'PUT');
 expect(putIndex).toBeGreaterThanOrEqual(0);
 expect(fetch.mock.calls.slice(putIndex + 1).every(([url]) => url.endsWith('/me'))).toBe(true);
 expect(sessionStorage.length).toBe(0);
});


it('restores the tab-scoped pilot challenge after SSO without automatically authorizing a task',async()=>{
  const launch = '#brand_id=alpha&application_id=p4-bape-price-verification&task_id=p4-task&code_challenge=' + 'A'.repeat(43);
  rememberPilotLogin(launch);
  const fetch = vi.fn(async url => Response.json(url.endsWith('/me')
    ? {employee_id:'synthetic-employee',name:'合成员工',status:'ACTIVE',revision:1,is_superadmin:false}
    : {brand_id:'alpha',name:'合成品牌',status:'ACTIVE'}));
  vi.stubGlobal('fetch', fetch);
  window.history.replaceState({}, '', '/');
  render(<App/>);
  await screen.findByText('合成品牌 · 价格核验 · 任务 p4-task');
  expect(window.location.pathname).toBe('/p4/connect');
  expect(pendingPilotLoginPath()).toBeNull();
  expect(fetch.mock.calls.some(([url])=>url.includes('/my-review-session-grants'))).toBe(false);
});

it.each([
  [false, '/workspace', '今天，把重要的工作交给系统。', 8],
  [true, '/admin/cockpit', '综合驾驶舱', 8],
])('按岗位进入数字工作站且只显示一套导航（超管=%s）', async (admin, path, title, count) => {
  backend(admin);
  render(<App/>);
  await screen.findByRole('heading',{name:title,level:1});
  expect(location.pathname).toBe(path);
  expect(document.querySelectorAll('.dw-nav a')).toHaveLength(count);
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

it('仅为重新登录的原员工恢复复查编号，并重新核对品牌范围', async()=>{
  const {saveReviewLogin,pendingReviewLogin}=await import('./workspace/reviewNavigation');
  const brand='f394db42f21dc0b14546113c6bad3224';
  saveReviewLogin('synthetic-employee','test-review-03');
  expect(pendingReviewLogin('other')).toBeNull();
  backend();
  render(<App/>);
  await screen.findByText('该品牌不存在或当前账号无权访问。');
  expect(location.pathname).toBe('/workspace/p4');
  expect(new URLSearchParams(location.search).get('task_id')).toBe('test-review-03');
  expect(new URLSearchParams(location.search).get('brand_id')).toBe(brand);
  expect(screen.queryByRole('region',{name:'碧柔 P4 复查'})).toBeNull();
  expect(pendingReviewLogin('synthetic-employee')).toBeNull();
});

it.each([false,true])('在工作站复查页按独立执行权限展示输入区（执行=%s）',async execute=>{
  const {bioreBrand:brand,bioreApp:app}=await import('./api/p4');
  const actions=execute?['view','execute']:['view'];
  const user={employee_id:'fixture',name:'员工',status:'ACTIVE',revision:1,is_superadmin:false};
  const transport=vi.fn(async(path)=>{
    const url=new URL(path,location.origin);
    if(url.pathname.endsWith('/me')) return Response.json(user);
    if(url.pathname.endsWith('/brands')) return Response.json({items:[{brand_id:brand,name:'碧柔',status:'ACTIVE'}],next_cursor:null});
    if(url.pathname.endsWith('/applications')) return Response.json({items:[{application_id:app,name:'碧柔复查',module_id:'P4',active:true,actions:['view','execute']}],next_cursor:null});
    if(url.pathname.endsWith('/permissions')) return Response.json({brand_id:brand,employee_id:user.employee_id,permissions:actions.map(action=>({application_id:app,module_id:'P4',action}))});
    return Response.json({items:[],next_cursor:null});
  });
  vi.stubGlobal('fetch',transport);
  window.history.replaceState({},'', '/workspace/p4?brand_id='+brand);
  render(<App/>);
  await screen.findByRole('region',{name:'碧柔 P4 复查'});
  expect(Boolean(screen.queryByRole('region',{name:'准备复查'}))).toBe(execute);
  expect(transport.mock.calls.some(([url])=>url.includes('/dispatch'))).toBe(false);
});


it.each(['/workspace/apps','/workspace/p1'])('碧柔日报在 %s 直达同源日报页面', async entry => {
  const brand = 'f394db42f21dc0b14546113c6bad3224';
  const app = { application_id:'p1-biore-daily-report', module_id:'P1', name:'碧柔日报', actions:['view'], active:true };
  vi.stubGlobal('fetch', vi.fn(async raw => {
    const path = new URL(raw, location.origin).pathname;
    const employee = 'employee-daily';
    const body = path.endsWith('/me') ? {employee_id:employee,name:'员工',status:'ACTIVE',revision:1,is_superadmin:false}
      : path.endsWith('/permissions') ? {employee_id:employee,brand_id:brand,permissions:[{...app,action:'view'}]}
      : {items:path.endsWith('/applications') ? [app] : [{brand_id:brand,name:'碧柔',status:'ACTIVE'}],next_cursor:null};
    return Response.json(body);
  }));
  window.history.replaceState({},'',entry+'?brand_id='+brand);
  render(<App/>);
  const link = await screen.findByRole('link',{name:/碧柔日报/});
  expect(link.getAttribute('href')).toBe('/p1/'+brand+'/p1-biore-daily-report/');
});

import React from 'react';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {Link,MemoryRouter,Route,Routes} from 'react-router-dom';
import EmployeeWorkspace from './EmployeeWorkspace';
import {ApiError,coreAll,coreRequest,type CoreEmployee} from '../api/core';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreAll:vi.fn(),coreRequest:vi.fn()}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:employee,logout:vi.fn()})}));
const employee:CoreEmployee={employee_id:'one',name:'合成员工',status:'ACTIVE',revision:1,is_superadmin:false};
const brands=['a','b'].map(id=>({brand_id:id,name:'品牌'+id,status:'ACTIVE',access_epoch:1,revision:1}));
const app={application_id:'app',module_id:'P1',name:'旧业务应用',active:true,revision:1,actions:['view']};
const permission=(id:string,brand:string)=>({employee_id:id,brand_id:brand,permissions:[{module_id:'P1',application_id:'app',action:'view'}],authorization_revision:1});
const deferred=()=>{let resolve!:(v:any)=>void;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
function page(user=employee,section='history') {return <MemoryRouter initialEntries={['/workspace/'+section+'?brand_id=a']}>
  <Link to={'/workspace/'+section+'?brand_id=b'}>切换范围</Link><Routes><Route path="/workspace/:section?" element={<EmployeeWorkspace user={user}/>}/></Routes>
</MemoryRouter>;}
beforeEach(()=>{
  vi.mocked(coreAll).mockImplementation(async path=>path==='/brands'?brands as any:[app] as any);
  vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/permissions')?permission('one',new URLSearchParams(path.split('?')[1]).get('brand_id')!):path.startsWith('/me/platform-tasks')?{source:'core_executions',items:[]}:{items:[]});
});
afterEach(()=>{cleanup();vi.resetAllMocks();});

const registered=[
  ['history','first','same-app'],
  ['home','second','same-app'],
  ['workbench-p4','third','same-app'],
];
function allBrandReview(section:string,brand_id:string,application_id:string,canView:boolean) {
  HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  HTMLDialogElement.prototype.close=function(){this.open=false;};
  const original={...brands[0],brand_id,name:'任务品牌'};
  const review={...app,module_id:'P4',application_id,name:'复查应用'};
  const row={execution_id:'review-1',task_id:'task-1',brand_id,application_id,state:'EXPIRED',
    display_name:'原复查任务',created_at:'2026-12-02T16:00:00Z'};
  vi.mocked(coreAll).mockImplementation(async path=>path==='/brands'?[original,brands[1]] as any:[review] as any);
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path.startsWith('/me/permissions')){
      const id=new URLSearchParams(path.split('?')[1]).get('brand_id')!;
      return {...permission('one',id),permissions:canView||id!==brand_id?[{module_id:'P4',application_id,action:'view'}]:[]};
    }
    if(path==='/me/platform-tasks/review-1')return {...row,module_id:'P4',source_state:'NOT_CONNECTED',
      business_state:'UNKNOWN',error_code:null,receipt:null,evidence_ref:null};
    if(path.startsWith('/me/platform-tasks'))return {source:'core_executions',
      items:section==='home'&&!path.includes('include_counts=true')?[]:[row]};
    return {items:[]};
  });
  render(<MemoryRouter initialEntries={['/workspace/'+section]}><Routes>
    <Route path="/workspace/:section?" element={<EmployeeWorkspace user={employee}/>}/></Routes></MemoryRouter>);
}

it.each(registered)('全部品牌 %s 从原任务按本品牌查看授权打开详情，不增加执行权限',async(section,id,application)=>{
  allBrandReview(section,id,application,true);
  fireEvent.click(await screen.findByRole('button',{name:'查看详情'}));
  expect(await screen.findByText('待核实')).toBeTruthy();
  expect(vi.mocked(coreRequest).mock.calls.some(([url])=>url==='/me/platform-tasks/review-1')).toBe(true);
  expect(screen.queryByText('沿用品牌和应用新建任务')).toBeNull();
  expect(vi.mocked(coreRequest).mock.calls.every(([,options])=>!options?.method||options.method==='GET')).toBe(true);
});

it('全部品牌不能借用其他品牌的同名应用授权打开原单',async()=>{
  allBrandReview('workbench-p4',registered[0][1],registered[0][2],false);
  fireEvent.click(await screen.findByRole('button',{name:'查看详情'}));
  await screen.findByText('当前账号无权查看此任务。');
  expect(vi.mocked(coreRequest).mock.calls.some(([url])=>url==='/me/platform-tasks/review-1')).toBe(false);
});

it('搜索控件在工作总览等授权核对后可用',async()=>{
  render(page(employee,'home'));
  const search=screen.getByRole('searchbox',{name:'任务编号、执行编号或品牌'});
  expect((search as HTMLInputElement).disabled).toBe(true);
  await screen.findByText('当前可见范围没有平台派发记录。');
  expect((search as HTMLInputElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole('link',{name:'执行记录'}));
  await screen.findByText('当前可见范围没有平台派发记录。');
  expect(screen.queryByRole('searchbox')).toBeNull();
});

it('全部品牌的工作台只显示品牌各自有查看权限的已开通应用',async()=>{
  const daily={...app,name:'日报采集',module_id:'P1'};
  const hidden={...daily,application_id:'hidden',name:'不可查看的应用'};
  const media={...daily,application_id:'media',name:'其他工作台应用',module_id:'P2'};
  const denied={...brands[0],brand_id:'denied',name:'已撤权品牌'};
  vi.mocked(coreAll).mockImplementation(async path=>{
    if(path==='/brands')return [...brands,denied];
    if(path==='/applications?brand_id=a')return [daily,hidden,media];
    if(path==='/applications?brand_id=b')return [{...daily,name:'品牌 B 周报'}];
    throw new ApiError(404,'RESOURCE_NOT_FOUND');
  });
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path.startsWith('/me/platform-tasks?'))return {source:'core_executions',items:[],next_cursor:null};
    const brand=new URL(path,'http://localhost').searchParams.get('brand_id')!;
    return permission('one',brand);
  });
  render(<MemoryRouter initialEntries={['/workspace/workbench-p1']}>
    <Routes><Route path="/workspace/:section?" element={<EmployeeWorkspace user={employee}/>}/></Routes>
  </MemoryRouter>);
  expect(await screen.findByText('日报采集')).toBeTruthy();
  expect(screen.getByText('品牌 B 周报')).toBeTruthy();
  expect(screen.getByRole('heading',{name:'可用应用',level:2})).toBeTruthy();
  expect(screen.queryByText('不可查看的应用')).toBeNull();
  expect(screen.queryByText('其他工作台应用')).toBeNull();
  expect(screen.queryByRole('link',{name:'查看已撤权品牌的应用'})).toBeNull();
  fireEvent.click(screen.getByRole('link',{name:'查看品牌a的应用'}));
  expect(await screen.findByText('日报采集')).toBeTruthy();
  expect(screen.queryByText('品牌 B 周报')).toBeNull();
  await waitFor(()=>expect(vi.mocked(coreRequest).mock.calls.some(([path])=>{
    const url=new URL(path,'http://localhost');
    return url.pathname==='/me/platform-tasks' && url.searchParams.get('brand_id')==='a';
  })).toBe(true));
  const paths=vi.mocked(coreRequest).mock.calls.map(([path])=>new URL(path,'http://localhost'));
  expect(paths.every(url=>url.pathname==='/me/permissions' || (url.pathname==='/me/platform-tasks' &&
    url.searchParams.get('view')==='tasks' && url.searchParams.get('module_id')==='P1'))).toBe(true);
});

it('全部品牌的应用读取失败时不显示空目录或未经完成核对的应用',async()=>{
  vi.mocked(coreAll).mockImplementation(async path=>{
    if(path==='/brands')return brands;
    if(path==='/applications?brand_id=a')return [app];
    throw new ApiError(503,'DEPENDENCY_UNAVAILABLE');
  });
  render(<MemoryRouter initialEntries={['/workspace/workbench-p1']}>
    <Routes><Route path="/workspace/:section?" element={<EmployeeWorkspace user={employee}/>}/></Routes>
  </MemoryRouter>);
  expect((await screen.findByRole('alert')).textContent).toContain('工作范围暂时无法读取');
  expect(screen.queryByText('此工作台没有可查看的应用。')).toBeNull();
  expect(screen.queryByText(app.name)).toBeNull();
});

it.each([{employee_id:'other',brand_id:'a'},{employee_id:'one',brand_id:'b'}])('历史记录拒绝不属于当前员工或品牌的授权响应：%o',async bad=>{
  vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/permissions')?{...permission('one','a'),...bad}:{items:[]});
  render(page());
  await screen.findByRole('alert');
  expect(screen.queryByRole('option',{name:'旧业务应用'})).toBeNull();
  expect(vi.mocked(coreRequest).mock.calls.some(([path])=>path.startsWith('/me/platform-tasks'))).toBe(false);
});

it('切换品牌后丢弃迟到的旧品牌授权，不触发旧品牌历史读取',async()=>{
  const old=deferred();let previous:AbortSignal|undefined;
  vi.mocked(coreRequest).mockImplementation(async(path,opts)=>{
    if(path==='/me/permissions?brand_id=a'){previous=opts?.signal ?? undefined;return old.promise;}
    if(path==='/me/permissions?brand_id=b')return permission('one','b');
    if(path.startsWith('/me/platform-tasks'))return {source:'core_executions',items:[]};
    return {items:[]};
  });
  render(page());await waitFor(()=>expect(previous).toBeDefined());
  fireEvent.click(screen.getByText('切换范围'));
  await waitFor(()=>expect(vi.mocked(coreRequest).mock.calls.some(([path])=>path==='/me/permissions?brand_id=b')).toBe(true));
  expect(previous?.aborted).toBe(true);
  await act(async()=>old.resolve(permission('one','a')));
  expect(vi.mocked(coreRequest).mock.calls.some(([path])=>path.startsWith('/me/platform-tasks?brand_id=a'))).toBe(false);
});

it('切换员工后反馈不接收上一个员工迟到的读取结果',async()=>{
  const old=deferred();let previous:AbortSignal|undefined;let reads=0;
  vi.mocked(coreRequest).mockImplementation(async(path,opts)=>{
    if(path==='/me/feedback'){reads++;if(reads===1){previous=opts?.signal ?? undefined;return old.promise;}return {items:[]};}
    if(path.startsWith('/me/permissions'))return permission('one','a');
    return {items:[]};
  });
  const view=render(page(employee,'feedback'));await waitFor(()=>expect(previous).toBeDefined());
  view.rerender(page({...employee,employee_id:'two'},'feedback'));
  await waitFor(()=>expect(reads).toBe(2));expect(previous?.aborted).toBe(true);
  await act(async()=>old.resolve({items:[{id:'old',category:'problem',status:'new',content:'旧员工的反馈',reply:'',created_at:'2026-01-01T00:00:00Z'}]}));
  expect(screen.queryByText('旧员工的反馈')).toBeNull();
});

it('切换员工后丢弃旧员工迟到的品牌授权',async()=>{
  const old=deferred();let previous:AbortSignal|undefined;let reads=0;
  vi.mocked(coreRequest).mockImplementation(async(path,opts)=>{
    if(path.startsWith('/me/permissions')){reads++;if(reads===1){previous=opts?.signal ?? undefined;return old.promise;}return permission('two','a');}
    if(path.startsWith('/me/platform-tasks'))return {source:'core_executions',items:[]};
    return {items:[]};
  });
  const view=render(page());await waitFor(()=>expect(previous).toBeDefined());
  view.rerender(page({...employee,employee_id:'two'}));
  await waitFor(()=>expect(reads).toBe(2));expect(previous?.aborted).toBe(true);
  await act(async()=>old.resolve(permission('one','a')));
  await screen.findByText('当前可见范围没有平台派发记录。');
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['home','history'])('全部品牌的 %s 仅读取公共列表，不自动查询单一品牌的报告或权限',async section=>{
  const first={...brands[0],name:'品牌甲'};
  vi.mocked(coreAll).mockImplementation(async path=>path==='/brands'?[first,brands[1]] as any:[app] as any);
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path.startsWith('/me/permissions'))throw new ApiError(503,'UNAVAILABLE');
    if(path.startsWith('/me/platform-tasks') && section==='home' && !path.includes('include_counts=true'))
      return {source:'core_executions',items:[]};
    if(path.startsWith('/me/platform-tasks'))return {source:'core_executions',items:[{execution_id:'normal-1',
      task_id:'task-1',brand_id:'b',application_id:'app',state:'FAILED',display_name:'品牌乙普通任务',created_at:'2026-12-02T16:00:00Z'}]};
    return {items:[]};
  });
  render(<MemoryRouter initialEntries={['/workspace/'+section]}><Routes>
    <Route path="/workspace/:section?" element={<EmployeeWorkspace user={employee}/>}/></Routes></MemoryRouter>);
  expect(await screen.findByText('品牌乙普通任务')).toBeTruthy();
  expect(vi.mocked(coreRequest).mock.calls.some(([url])=>/permissions|review-collections|browser-jobs/.test(url))).toBe(false);
});

it.each([{brand_id:'b',application_id:'app'}, {brand_id:'a',application_id:'ungranted'}])(
  '首页预览和继续上次工作拒绝范围外的记录 %o',async mismatch=>{
    HTMLDialogElement.prototype.showModal=function(){this.open=true;};
    HTMLDialogElement.prototype.close=function(){this.open=false;};
    const row={...mismatch,execution_id:'other-task',task_id:'ref',display_name:'越界任务',
      state:'SCHEDULED',created_at:'2026-12-02T16:00:00Z'};
    vi.mocked(coreRequest).mockImplementation(async path=>{
      if(path.startsWith('/me/permissions'))return permission('one','a');
      if(path.startsWith('/me/platform-tasks'))return {source:'core_executions',items:[row],next_cursor:null};
      return {items:[],next_cursor:null};
    });
    render(page(employee,'home'));
    const button=await screen.findByRole('button',{name:'继续上次工作'});
    await waitFor(()=>expect(screen.getAllByText('暂时无法读取。').length).toBeGreaterThanOrEqual(2));
    expect(screen.queryByText('越界任务')).toBeNull();
    fireEvent.click(button);
    expect(await screen.findByText('任务暂时无法读取。')).toBeTruthy();
    expect(vi.mocked(coreRequest).mock.calls.some(([url])=>url.includes('/me/platform-tasks/other-task'))).toBe(false);
  });

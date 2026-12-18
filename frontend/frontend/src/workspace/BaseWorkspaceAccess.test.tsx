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

it('全部品牌复查任务从同一个工作台进入详情，应用名称与新建权限仅用该行品牌的授权',async()=>{
  if(!HTMLDialogElement.prototype.showModal){
    HTMLDialogElement.prototype.showModal=function(){this.open=true;};
    HTMLDialogElement.prototype.close=function(){this.open=false;};
  }
  const reviewBrands=brands.map(item=>({...item,brand_id:item.brand_id.repeat(32)}));
  const module_id='P4',application_id='p4-aape-price-verification';
  const rows=reviewBrands.map(({brand_id},i)=>({task_id:'task-'+i,execution_id:'exec-'+i,
    brand_id,application_id,state:'EXPIRED',created_at:'2026-12-02T16:00:00Z'}));
  const brandOf=(path:string)=>new URL(path,'http://localhost').searchParams.get('brand_id')!;
  vi.mocked(coreAll).mockImplementation(async path=>path==='/brands'?reviewBrands:[{
    ...app,name:'核价'+brandOf(path)[0],application_id,module_id,actions:['view','execute','file.upload'],
  }]);
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path==='/me/platform-tasks?module_id=P4&view=tasks')return {source:'core_executions',items:rows};
    const id=brandOf(path);
    return {...permission('one',id),permissions:(id===rows[0].brand_id?['view','execute','file.upload']:['view'])
      .map(action=>({module_id,application_id,action}))};
  });
  render(<MemoryRouter initialEntries={['/workspace/workbench-p4']}>
    <Routes><Route path="/workspace/:section?" element={<EmployeeWorkspace user={employee}/>}/></Routes>
  </MemoryRouter>);
  const details=await screen.findAllByRole('button',{name:'查看详情'});
  expect(screen.getByRole('link',{name:/创建复查任务/}).getAttribute('href')).toContain('module=P4');
  expect(details).toHaveLength(2);
  for(const [i,button] of details.entries()){
    expect(button.closest('li')?.textContent).toContain('核价'+rows[i].brand_id[0]);
    fireEvent.click(button);
    expect((await screen.findByRole('region',{name:'已过期的复查任务'})).textContent).toContain(rows[i].task_id);
    const create=screen.queryByRole('link',{name:'沿用品牌和应用新建任务'});
    if(i===0)expect(create?.getAttribute('href')).toContain(rows[0].brand_id);
    else expect(create).toBeNull();
    fireEvent.click(screen.getByRole('button',{name:'关闭任务详情'}));
  }
  expect(vi.mocked(coreRequest).mock.calls.filter(([path])=>path.startsWith('/me/permissions'))).toHaveLength(2);
});

it.each(['home','history'])('全部品牌的 %s 不因单个品牌报告权限暂时无法读取而丢失其他任务',async section=>{
  const af={...brands[0],brand_id:'e4df136a99874a164cf5910e8f8921c9',name:'品牌甲'};
  vi.mocked(coreAll).mockImplementation(async path=>path==='/brands'?[af,brands[1]] as any:[app] as any);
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
  expect(await screen.findByText(/的复查报告暂时无法读取/)).toBeTruthy();
  expect(await screen.findByText('品牌乙普通任务')).toBeTruthy();
});

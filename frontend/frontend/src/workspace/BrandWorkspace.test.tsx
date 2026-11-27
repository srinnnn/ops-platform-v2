import React from 'react';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,it,expect,vi} from 'vitest';
import {MemoryRouter,Routes,Route} from 'react-router-dom';
import BrandWorkspace from './BrandWorkspace';
import {ApiError,coreAll,coreRequest} from '../api/core';
import type {Application,Brand,Permissions} from './catalog';

const identity=vi.hoisted(()=>({employeeId:'test',isAdmin:false}));
vi.mock('../api/core',async importOriginal=>({...await importOriginal<typeof import('../api/core')>(),coreAll:vi.fn(),coreRequest:vi.fn()}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:identity.employeeId ? {employee_id:identity.employeeId,is_superadmin:identity.isAdmin} : null})}));
const brands:Brand[]=['a','b'].map(id=>({brand_id:id,name:'品牌'+id.toUpperCase(),status:'ACTIVE',access_epoch:1,revision:1}));
const apps=(name='A应用'):Application[]=>[{application_id:name,module_id:'P1',name,actions:['view'],active:true,revision:1}];
const permission=(brand='a',employee='test'):Permissions=>({
 employee_id:employee,brand_id:brand,authorization_revision:1,
 permissions:['A应用','B应用','新员工应用'].map(application_id=>({module_id:'P1',application_id,action:'view'}))
});
function deferred<T>() {
 let resolve!:(value:T)=>void;let reject!:(reason:Error)=>void;
 const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});
 return {promise,resolve,reject};
}
function tree(path='/brands/a') {return <MemoryRouter initialEntries={[path]}><Routes><Route path="/brands" element={<BrandWorkspace/>}/><Route path="/brands/:brandId" element={<BrandWorkspace/>}/><Route path="/brands/:brandId/applications/:applicationId" element={<BrandWorkspace/>}/></Routes></MemoryRouter>;}
it.each(['/brands/a','/brands/a/applications/A应用'])('denies a catalog entry without a current matching action at %s',async(path)=>{
 vi.mocked(coreAll).mockImplementation(async path=>path==='/brands'?brands:apps() as any);
 vi.mocked(coreRequest).mockResolvedValue({...permission(),permissions:[{module_id:'P2',application_id:'A应用',action:'view'},{module_id:'P1',application_id:'A应用',action:'execute'}]});
 render(tree(path));
 await screen.findByText(/授权版本 1/);
 expect(screen.queryByRole('button',{name:'查看应用入口'})).toBeNull();
 expect(screen.queryByText(/此应用尚未接入/)).toBeNull();
});
function successfulReads() {
 vi.mocked(coreAll).mockImplementation(async(path)=>path==='/brands'?brands:apps() as any);
 vi.mocked(coreRequest).mockResolvedValue(permission());
}
afterEach(()=>{cleanup();vi.resetAllMocks();identity.employeeId='test';identity.isAdmin=false;});

it('loads the brand directory and current brand permissions independently',async()=>{
 successfulReads();render(tree());
 expect(await screen.findByRole('button',{name:'选择品牌：品牌A'})).toBeTruthy();
 expect(await screen.findByText('A应用')).toBeTruthy();
 expect(screen.getByText(/授权版本 1/)).toBeTruthy();
 expect(screen.queryByRole('alert')).toBeNull();
});
it('only shows empty brands after a successful empty directory response',async()=>{
 vi.mocked(coreAll).mockResolvedValue([]);render(tree('/brands'));
 expect(await screen.findByText('暂无已授权品牌，请联系管理员。')).toBeTruthy();
 expect(coreRequest).not.toHaveBeenCalled();
});
it('offers brand management to an administrator when the enabled directory is empty',async()=>{
 identity.isAdmin=true;
 vi.mocked(coreAll).mockResolvedValue([]);render(tree('/brands'));
 const link=await screen.findByRole('link',{name:'前往品牌管理'});
 expect(link.getAttribute('href')).toBe('/admin/brands');
 expect(screen.queryByText('选择品牌')).toBeNull();
});
it('collapses and restores the brand directory without resetting its search',async()=>{
 vi.mocked(coreAll).mockResolvedValue(brands);
 render(tree('/brands'));
 const search=screen.getByRole('searchbox',{name:'搜索品牌'}) as HTMLInputElement;
 fireEvent.change(search,{target:{value:'品牌A'}});
 fireEvent.click(screen.getByRole('button',{name:'收起品牌目录'}));
 expect(screen.queryByRole('searchbox',{name:'搜索品牌'})).toBeNull();
 const reopen=screen.getByRole('button',{name:'展开品牌目录'});
 expect(reopen.getAttribute('aria-expanded')).toBe('false');
 fireEvent.click(reopen);
 expect((screen.getByRole('searchbox',{name:'搜索品牌'}) as HTMLInputElement).value).toBe('品牌A');
 await screen.findByRole('button',{name:'选择品牌：品牌A'});
});
it('does not show empty brands while directory loading outlives permissions',async()=>{
 const directory=deferred<Brand[]>();successfulReads();
 vi.mocked(coreAll).mockImplementation(async(path)=>path==='/brands'?directory.promise:apps() as any);
 render(tree());await act(async()=>{});
 expect(screen.queryByText('暂无已授权品牌，请联系管理员。')).toBeNull();
 expect(screen.queryByText('A应用')).toBeNull();
 await act(async()=>directory.resolve(brands));expect(await screen.findByText('A应用')).toBeTruthy();
});
it.each(['directory-first','permissions-first','same-turn'])('retains a directory failure when authorization succeeds: %s',async(order)=>{
 const directory=deferred<Brand[]>();const authorization=deferred<Permissions>();
 vi.mocked(coreAll).mockImplementation(async(path)=>path==='/brands'?directory.promise:apps() as any);
 vi.mocked(coreRequest).mockReturnValue(authorization.promise);
 render(tree());
 if(order==='directory-first') {await act(async()=>directory.reject(new Error('品牌目录读取失败')));await act(async()=>authorization.resolve(permission()));}
 else if(order==='permissions-first') {await act(async()=>authorization.resolve(permission()));await act(async()=>directory.reject(new Error('品牌目录读取失败')));}
 else await act(async()=>{directory.reject(new Error('品牌目录读取失败'));authorization.resolve(permission());});
 expect(screen.getByRole('alert').textContent).toContain('品牌目录读取失败');
 expect(screen.queryByText('暂无已授权品牌，请联系管理员。')).toBeNull();
 expect(screen.queryByText('A应用')).toBeNull();
});
it('keeps a permission failure when the directory later succeeds and hides entries',async()=>{
 const directory=deferred<Brand[]>();
 vi.mocked(coreAll).mockImplementation(async(path)=>path==='/brands'?directory.promise:apps() as any);
 vi.mocked(coreRequest).mockRejectedValue(new Error('权限读取失败'));render(tree());
 expect((await screen.findByRole('alert')).textContent).toContain('权限读取失败');
 await act(async()=>directory.resolve(brands));
 expect(screen.getByRole('alert').textContent).toContain('权限读取失败');
 expect(screen.queryByText('A应用')).toBeNull();expect(screen.queryByRole('button',{name:'查看应用入口'})).toBeNull();
});
it('clears loaded applications and permissions immediately when switching brands',async()=>{
 const nextPermission=deferred<Permissions>();successfulReads();
 vi.mocked(coreRequest).mockImplementation(async(path)=>path.includes('brand_id=b')?nextPermission.promise:permission() as any);
 render(tree());expect(await screen.findByText('A应用')).toBeTruthy();
 fireEvent.click(screen.getByRole('button',{name:'选择品牌：品牌B'}));
 expect(screen.queryByText('A应用')).toBeNull();expect(screen.queryByText(/授权版本/)).toBeNull();
 await act(async()=>nextPermission.resolve(permission('b')));expect(await screen.findByText('A应用')).toBeTruthy();
});
it('aborts old brand reads and ignores late applications and permission after rapid switches',async()=>{
 const oldApps=deferred<Application[]>();const oldPermission=deferred<Permissions>();let oldSignal:AbortSignal|undefined;
 vi.mocked(coreAll).mockImplementation(async(path,signal)=>{
  if(path==='/brands')return brands as any;
  if(path.includes('brand_id=a')){oldSignal=signal;return oldApps.promise as any;}
  return apps('B应用') as any;
 });
 vi.mocked(coreRequest).mockImplementation(async(path)=>path.includes('brand_id=a')?oldPermission.promise:permission('b') as any);
 render(tree());fireEvent.click(await screen.findByRole('button',{name:'选择品牌：品牌B'}));
 expect(await screen.findByText('B应用')).toBeTruthy();expect(oldSignal?.aborted).toBe(true);
 await act(async()=>{oldApps.resolve(apps('旧品牌内容'));oldPermission.resolve(permission());});
 expect(screen.queryByText('旧品牌内容')).toBeNull();expect(screen.getByText('B应用')).toBeTruthy();
});
it('reloads both catalogs on employee change and rejects late previous employee results',async()=>{
 const oldDirectory=deferred<Brand[]>();const oldApps=deferred<Application[]>();const oldPermission=deferred<Permissions>();let oldSignal:AbortSignal|undefined;
 vi.mocked(coreAll).mockImplementation(async(path,signal)=>{
  if(identity.employeeId==='test'){if(path==='/brands'){oldSignal=signal;return oldDirectory.promise as any;}return oldApps.promise as any;}
  return (path==='/brands'?[{...brands[0],name:'新员工品牌'}]:apps('新员工应用')) as any;
 });
 vi.mocked(coreRequest).mockImplementation(async()=>identity.employeeId==='test'?oldPermission.promise:permission('a','next') as any);
 const view=render(tree());identity.employeeId='next';view.rerender(tree());
 expect(await screen.findByText('新员工应用')).toBeTruthy();expect(oldSignal?.aborted).toBe(true);
 await act(async()=>{oldDirectory.resolve(brands);oldApps.resolve(apps('旧员工应用'));oldPermission.resolve(permission());});
 expect(screen.queryByText('旧员工应用')).toBeNull();expect(screen.getByRole('button',{name:'选择品牌：新员工品牌'})).toBeTruthy();
 expect(vi.mocked(coreAll).mock.calls.filter(([path])=>path==='/brands')).toHaveLength(2);expect(coreRequest).toHaveBeenCalledTimes(2);
});
it('clears already loaded employee entries while the new employee reads are pending',async()=>{
 successfulReads();const view=render(tree());expect(await screen.findByText('A应用')).toBeTruthy();
 const pending=deferred<Permissions>();vi.mocked(coreRequest).mockReturnValue(pending.promise);
 identity.employeeId='next';view.rerender(tree());expect(screen.queryByText('A应用')).toBeNull();
 await act(async()=>pending.resolve(permission('a','next')));expect(await screen.findByText('A应用')).toBeTruthy();
});
it('fails closed when permission response belongs to another brand',async()=>{
 successfulReads();vi.mocked(coreRequest).mockResolvedValue(permission('wrong'));render(tree());
 expect((await screen.findByRole('alert')).textContent).toContain('授权响应与当前员工或品牌不一致');
 expect(screen.queryByRole('button',{name:'查看应用入口'})).toBeNull();
});
it('retries a failed directory without treating it as a successful empty response',async()=>{
 successfulReads();vi.mocked(coreAll).mockRejectedValueOnce(new Error('品牌目录读取失败'));render(tree());
 expect(await screen.findByRole('alert')).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'重新读取品牌'}));
 expect(await screen.findByText('A应用')).toBeTruthy();await waitFor(()=>expect(screen.queryByRole('alert')).toBeNull());
});
it('reports directory and authorization failures independently',async()=>{
 vi.mocked(coreAll).mockRejectedValue(new Error('品牌目录读取失败'));
 vi.mocked(coreRequest).mockRejectedValue(new Error('权限读取失败'));render(tree());
 await waitFor(()=>expect(screen.getAllByRole('alert')).toHaveLength(2));
 expect(screen.queryByText('暂无已授权品牌，请联系管理员。')).toBeNull();
 expect(screen.queryByRole('button',{name:'查看应用入口'})).toBeNull();
});
it('retries permission failure and only restores entries after successful authorization',async()=>{
 successfulReads();vi.mocked(coreRequest).mockRejectedValueOnce(new Error('权限读取失败'));render(tree());
 expect(await screen.findByRole('alert')).toBeTruthy();expect(screen.queryByText('A应用')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'重新读取授权'}));
 expect(await screen.findByText('A应用')).toBeTruthy();expect(screen.queryByRole('alert')).toBeNull();
});

it('reloads the directory when the same employee becomes a superadmin',async()=>{
 const oldDirectory=deferred<Brand[]>();
 vi.mocked(coreAll).mockImplementation(async path=>path==='/brands'?oldDirectory.promise:[
  {...brands[0],display_name:'管理品牌',official_name:'官方名称 A',aliases:['别名 A']},
  {...brands[1],status:'INACTIVE'}
 ] as any);
 const view=render(tree('/brands'));
 const oldSignal=vi.mocked(coreAll).mock.calls[0][1];
 identity.isAdmin=true;view.rerender(tree('/brands'));
 expect(await screen.findByRole('button',{name:'选择品牌：管理品牌'})).toBeTruthy();
 expect(coreAll).toHaveBeenCalledWith('/admin/brands',expect.any(AbortSignal));
 expect(oldSignal?.aborted).toBe(true);
 await act(async()=>oldDirectory.resolve(brands));
 expect(screen.getAllByRole('button',{name:/选择品牌/})).toHaveLength(1);
});

it('keeps a directory-only admin out of an opened application even when Core returns actions',async()=>{
 identity.isAdmin=true;
 vi.mocked(coreAll).mockImplementation(async path=>(path==='/admin/brands'?
  [{...brands[0],official_name:'官方名称 A',aliases:['别名 A']}] : apps()) as any);
 vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/')?permission() as any:{
  employee_id:'test',brand_id:'a',configured:false,active:null,brand_epoch:null,current_brand_access_epoch:1,effective:false,revision:null
 } as any);
 render(tree('/brands/a/applications/A应用'));
 expect(await screen.findByText('品牌已启用，当前账号尚未配置该品牌业务权限。')).toBeTruthy();
 expect(screen.getByText('官方名称 A')).toBeTruthy();
 expect(screen.getByText('别名 A')).toBeTruthy();
 expect(screen.getByRole('link',{name:'查看品牌管理'}).getAttribute('href')).toBe('/admin/brands');
 expect(screen.queryByText(/此应用尚未接入/)).toBeNull();
 expect(coreRequest).toHaveBeenCalledWith('/me/permissions?brand_id=a',expect.anything());
 expect(coreRequest).toHaveBeenCalledWith('/employees/test/brand-memberships?brand_id=a',expect.anything());
});

it('searches only the employee directory and discards a stale search result',async()=>{
 const old=deferred<Brand[]>();
 vi.mocked(coreAll).mockImplementation(async path=>{
  if(path==='/brands')return [brands[0]] as any;
  if(path==='/brands?q=old')return old.promise as any;
  expect(path).toBe('/brands?q=AF%26HCO');
  return [brands[0]] as any;
 });
 render(tree('/brands'));
 expect(await screen.findByRole('button',{name:'选择品牌：品牌A'})).toBeTruthy();
 const input=screen.getByRole('searchbox');
 fireEvent.change(input,{target:{value:'old'}});
 const signal=vi.mocked(coreAll).mock.calls.at(-1)?.[1];
 fireEvent.change(input,{target:{value:'AF&HCO'}});
 expect(await screen.findByRole('button',{name:'选择品牌：品牌A'})).toBeTruthy();
 expect(signal?.aborted).toBe(true);
 await act(async()=>old.resolve([brands[1]]));
 expect(screen.queryByRole('button',{name:'选择品牌：品牌B'})).toBeNull();
 expect(vi.mocked(coreAll).mock.calls.every(([path])=>!path.startsWith('/admin/'))).toBe(true);
});

it.each([401,403])('clears directory data and drops late authorization after HTTP %s',async status=>{
 const pending=deferred<Permissions>();
 successfulReads();
 vi.mocked(coreRequest).mockReturnValue(pending.promise);
 vi.mocked(coreAll).mockImplementation(async path=>{
  if(path==='/brands')return brands as any;
  if(path.startsWith('/brands?'))throw new ApiError(status,status===401?'UNAUTHENTICATED':'PERMISSION_DENIED');
  return apps() as any;
 });
 render(tree());
 await screen.findByRole('button',{name:'选择品牌：品牌A'});
 const signal=vi.mocked(coreRequest).mock.calls[0][1]?.signal;
 fireEvent.change(screen.getByRole('searchbox'),{target:{value:'CK'}});
 await screen.findByRole('alert');
 await waitFor(()=>expect(signal?.aborted).toBe(true));
 await act(async()=>pending.resolve(permission()));
 expect(screen.queryByRole('button',{name:/选择品牌/})).toBeNull();
 expect(screen.queryByText('A应用')).toBeNull();
});

it('clears directory at logout and reloads at next login',async()=>{
 successfulReads();
 const view=render(tree('/brands'));
 await screen.findByRole('button',{name:'选择品牌：品牌A'});
 const signal=vi.mocked(coreAll).mock.calls[0][1];
 identity.employeeId='';view.rerender(tree('/brands'));
 expect(signal?.aborted).toBe(true);
 expect(screen.queryByRole('button',{name:/选择品牌/})).toBeNull();
 identity.employeeId='next';vi.mocked(coreAll).mockResolvedValue([brands[1]]);
 view.rerender(tree('/brands'));
 expect(await screen.findByRole('button',{name:'选择品牌：品牌B'})).toBeTruthy();
 expect(screen.queryByRole('button',{name:'选择品牌：品牌A'})).toBeNull();
});

it('opens the scoped Biore workspace from the current brand directory for an authorized employee',async()=>{
 const brand_id='f394db42f21dc0b14546113c6bad3224', application_id='p4-biore-review';
 const app={module_id:'P4',application_id,name:'P4 复查',actions:['execute'],active:true,revision:1};
 vi.mocked(coreAll).mockImplementation(async path=>path==='/brands'?[{...brands[0],brand_id,name:'碧柔'}]:[app] as any);
 vi.mocked(coreRequest).mockResolvedValue({...permission(brand_id),permissions:[{module_id:'P4',application_id,action:'execute'}]});
 const transport=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>new Response(JSON.stringify({items:[],next_cursor:null})));
 try {
   render(tree('/brands/'+brand_id));
   fireEvent.click(await screen.findByRole('button',{name:'查看应用入口'}));
   expect(await screen.findByRole('region',{name:'碧柔 P4 复查'})).toBeTruthy();
   await screen.findByText('暂无复查任务。');
 } finally {transport.mockRestore();}
});

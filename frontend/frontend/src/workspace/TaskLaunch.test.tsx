import React from 'react';
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {MemoryRouter, useLocation, useSearchParams} from 'react-router-dom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {ApiError, coreAll, coreRequest} from '../api/core';
import {bioreApp, bioreBrand} from '../api/p4';
import TaskLaunch, {ApplicationWorkbench, TaskLaunchModal} from './TaskLaunch';

vi.mock('../api/core', async original => ({...await original<typeof import('../api/core')>(), coreAll:vi.fn(), coreRequest:vi.fn()}));
beforeEach(() => {vi.mocked(coreAll).mockResolvedValue([]);});
afterEach(() => {cleanup(); vi.resetAllMocks();});

const daily={application_id:'daily',module_id:'P1',name:'日报采集',actions:['view','execute'],active:true,revision:1};
const audit={...daily,application_id:'audit',name:'日报核验',actions:['view']};
const biore={...daily,application_id:bioreApp,name:'碧柔复查',module_id:'P4',actions:['view','execute','file.upload']};
const template={can_use:true,template_id:'company-1',scope:'company',brand_id:'alpha',module_id:'P1',application_id:'daily',
  name:'共享日报',description:'核对当天收集范围',archived:false,revision:1};
const entry={brand_id:'alpha',module_id:'P1',application_id:'daily',entry:'',reason:'NOT_RELEASED'};

it('同一品牌的 P1 能列出不同应用，授权与模块范围保持独立', () => {
  render(<MemoryRouter><ApplicationWorkbench brand="alpha" module="P1" apps={[daily,audit,biore]}/></MemoryRouter>);
  expect(screen.getByRole('link',{name:'为日报采集创建任务'}).getAttribute('href')).toBe('/workspace/create?brand_id=alpha&module=P1&application_id=daily');
  expect(screen.getByText('日报核验')).toBeTruthy();
  expect(screen.queryByRole('link',{name:'为日报核验创建任务'})).toBeNull();
  expect(screen.queryByText('碧柔复查')).toBeNull();
});

it('任务按工作台选应用，基础版只查询状态', async () => {
  vi.mocked(coreRequest).mockResolvedValue({brand_id:'alpha',module_id:'P1',application_id:'daily',entry:'',reason:'NOT_RELEASED'});
  render(<MemoryRouter initialEntries={['/workspace/create?brand_id=alpha']}><TaskLaunch brand="alpha" apps={[daily,audit,biore]}/></MemoryRouter>);
  fireEvent.change(screen.getByRole('combobox',{name:'业务工作台'}),{target:{value:'P1'}});
  expect(screen.getByRole('option',{name:'日报核验'})).toBeTruthy();
  expect(screen.queryByRole('option',{name:'碧柔复查'})).toBeNull();
  fireEvent.change(screen.getByRole('combobox',{name:'应用'}),{target:{value:'daily'}});
  expect(await screen.findByText('该应用暂未开放任务执行。')).toBeTruthy();
  expect(coreRequest).toHaveBeenCalledTimes(1);
  expect(coreRequest).toHaveBeenCalledWith('/me/workbench-task-entry?brand_id=alpha&application_id=daily',{signal:expect.any(AbortSignal)});
  expect(screen.queryByRole('button',{name:'打开任务表单'})).toBeNull();
  fireEvent.change(screen.getByRole('combobox',{name:'业务工作台'}),{target:{value:'P4'}});
  expect((screen.getByRole('combobox',{name:'应用'}) as HTMLSelectElement).value).toBe('');
});

it.each([
  {brand_id:'foreign', entry:'', reason:'NOT_RELEASED'},
  {brand_id:bioreBrand, entry:bioreApp, reason:'AVAILABLE'},
])('基础平台拒绝不匹配或意外开放的业务入口：%j', async (response) => {
  vi.mocked(coreRequest).mockResolvedValue({...response,module_id:'P4',application_id:bioreApp});
  render(<MemoryRouter initialEntries={[`/workspace/create?brand_id=${bioreBrand}&module=P4&application_id=${bioreApp}&task_entry=biore`]}>
    <TaskLaunch brand={bioreBrand} apps={[biore]}/>
  </MemoryRouter>);
  expect((await screen.findByRole('alert')).textContent).toContain('暂时无法核对应用状态');
  expect(screen.queryByRole('button',{name:'打开任务表单'})).toBeNull();
  expect(coreRequest).toHaveBeenCalledTimes(1);
});

it('个人和公司模板按当前应用读取与预选，换应用丢弃模板且不派发',async()=>{
  const staging={...daily,application_id:'staging',name:'核对记录'};
  vi.mocked(coreRequest).mockResolvedValueOnce(entry).mockResolvedValueOnce({...entry,application_id:'staging'});
  vi.mocked(coreAll).mockResolvedValueOnce([template,{...template,template_id:'personal-1',scope:'personal',name:'我的日报',description:''}]);
  render(<MemoryRouter initialEntries={['/workspace/create?brand_id=alpha&module=P1&application_id=daily&template_id=company-1']}>
    <TaskLaunch brand="alpha" apps={[daily,staging]}/>
  </MemoryRouter>);
  const picker=(await screen.findByRole('combobox',{name:'使用模板（可选）'})) as HTMLSelectElement;
  expect(picker.value).toBe('company-1');
  expect(screen.getByText(template.description)).toBeTruthy();
  expect(vi.mocked(coreAll)).toHaveBeenCalledWith('/me/workflow-templates?brand_id=alpha&application_id=daily',expect.any(AbortSignal));
  fireEvent.change(picker,{target:{value:'personal-1'}});
  expect(picker.value).toBe('personal-1');
  expect(screen.queryByText(template.description)).toBeNull();
  fireEvent.change(screen.getByRole('combobox',{name:'应用'}),{target:{value:'staging'}});
  expect(screen.queryByRole('option',{name:'共享日报 · 公司模板'})).toBeNull();
  await screen.findByText('当前应用暂无可用模板。');
  expect((screen.getByRole('combobox',{name:'使用模板（可选）'}) as HTMLSelectElement).value).toBe('');
  expect(screen.queryByText('该模板已不可用，请选择其他模板。')).toBeNull();
  expect(screen.queryByRole('button',{name:'打开任务表单'})).toBeNull();
  expect(vi.mocked(coreRequest).mock.calls.every(([path])=>path.startsWith('/me/workbench-task-entry?'))).toBe(true);
});

it.each([
  {brand_id:'foreign'}, {application_id:'audit'}, {archived:true},
])('拒绝错范围或已归档的模板应答 %j',async(overrides)=>{
  vi.mocked(coreRequest).mockResolvedValue(entry);
  vi.mocked(coreAll).mockResolvedValueOnce([{...template,...overrides}]);
  render(<MemoryRouter initialEntries={['/workspace/create?brand_id=alpha&module=P1&application_id=daily&template_id=company-1']}>
    <TaskLaunch brand="alpha" apps={[daily]}/>
  </MemoryRouter>);
  expect((await screen.findByRole('alert')).textContent).toContain('暂时无法读取该应用的模板。');
  expect(screen.queryByText(template.description)).toBeNull();
});

it('拒绝通过旧链接访问已撤权或不可见的模板',async()=>{
  vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(404,'RESOURCE_NOT_FOUND')).mockResolvedValueOnce(entry);
  render(<MemoryRouter initialEntries={['/workspace/create?brand_id=alpha&module=P1&application_id=daily&template_id=removed']}>
    <TaskLaunch brand="alpha" apps={[daily]}/>
  </MemoryRouter>);
  expect((await screen.findByRole('alert')).textContent).toContain('当前账号无权使用该应用创建任务');
  expect(coreAll).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'重新核对'}));
  expect((await screen.findByRole('alert')).textContent).toContain('该模板已不可用，请选择其他模板。');
});

describe('创建任务弹窗', () => {
  const prototype = HTMLDialogElement.prototype;
  const nativeMethods = {
    showModal: Object.getOwnPropertyDescriptor(prototype,'showModal'),
    close: Object.getOwnPropertyDescriptor(prototype,'close'),
  };
  const alpha = {brand_id:'alpha',name:'甲品牌',status:'ACTIVE',access_epoch:1,revision:1};
  const beta = {...alpha,brand_id:'beta',name:'乙品牌'};
  const inactive = {...alpha,brand_id:'inactive',name:'停用品牌',status:'INACTIVE'};
  const brands = [alpha,beta,inactive];
  const state = {returnSection:'workbench-p1',returnBrandId:'alpha'};

  beforeEach(() => {
    Object.defineProperties(prototype, {
      showModal:{configurable:true,value(this:HTMLDialogElement){this.setAttribute('open','');}},
      close:{configurable:true,value(this:HTMLDialogElement){this.removeAttribute('open');}},
    });
  });
  afterEach(() => {
    cleanup();
    for (const [method, descriptor] of Object.entries(nativeMethods)) {
      if (descriptor) Object.defineProperty(prototype,method,descriptor);
      else Reflect.deleteProperty(prototype,method);
    }
  });

  function RouteProbe() {
    const location = useLocation();
    return <output aria-label="路由快照">{JSON.stringify([location.search,location.state])}</output>;
  }

  it('通过现有链接打开并在换品牌时保留返回位置，清空原应用与模板', async () => {
    vi.mocked(coreRequest).mockResolvedValue(entry);
    vi.mocked(coreAll).mockResolvedValue([template]);
    function Page() {
      const [params] = useSearchParams();
      const location = useLocation();
      return <>
        <ApplicationWorkbench brand="alpha" module="P1" apps={[daily]}/>
        {location.pathname.endsWith('/create') && <TaskLaunchModal brands={brands} brand={params.get('brand_id') || ''}
          apps={[daily,audit]} onClose={vi.fn()}/>}
        <RouteProbe/>
      </>;
    }
    render(<MemoryRouter initialEntries={['/workspace/workbench-p1?brand_id=alpha']}><Page/></MemoryRouter>);
    fireEvent.click(screen.getByRole('link',{name:'为日报采集创建任务'}));
    const modal = within(screen.getByRole('dialog',{name:'创建任务'}));
    expect(modal.getByRole('button',{name:'创建任务'}).hasAttribute('disabled')).toBe(true);
    expect(modal.queryByRole('option',{name:'停用品牌'})).toBeNull();
    expect(await modal.findByText('该应用暂未开放任务执行。')).toBeTruthy();
    fireEvent.change(await modal.findByRole('combobox',{name:'使用模板（可选）'}),{target:{value:'company-1'}});
    expect(JSON.parse(screen.getByLabelText('路由快照').textContent || '[]')).toEqual([
      '?brand_id=alpha&module=P1&application_id=daily&template_id=company-1',state,
    ]);
    fireEvent.change(modal.getByRole('combobox',{name:'品牌'}),{target:{value:'beta'}});
    expect(JSON.parse(screen.getByLabelText('路由快照').textContent || '[]')).toEqual(['?brand_id=beta&module=P1',state]);
    expect((modal.getByRole('combobox',{name:'应用'}) as HTMLSelectElement).value).toBe('');
    expect(modal.queryByText('该应用暂未开放任务执行。')).toBeNull();
    expect(coreRequest).toHaveBeenCalledTimes(1);
  });

  it.each(['加载中','读取失败','品牌无权查看'])('品牌范围%s时不查询遗留应用', (situation) => {
    const brand = situation === '品牌无权查看' ? 'foreign' : 'alpha';
    render(<MemoryRouter initialEntries={[`/workspace/create?brand_id=${brand}&module=P1&application_id=daily`]}>
      <TaskLaunchModal brands={brands} brand={brand} apps={[daily]} loading={situation==='加载中'}
        error={situation==='读取失败'?'品牌目录暂不可用。':undefined} onClose={vi.fn()}/>
    </MemoryRouter>);
    expect(screen.getByRole('combobox',{name:'应用'}).hasAttribute('disabled')).toBe(true);
    expect(coreRequest).not.toHaveBeenCalled();
    expect(coreAll).not.toHaveBeenCalled();
  });

  it('取消、关闭、点击背景及 Escape 都经过同一路由关闭回调', () => {
    const onClose = vi.fn();
    const page = (open:boolean) => <MemoryRouter><TaskLaunchModal open={open} brands={brands} brand="alpha" apps={[]} onClose={onClose}/></MemoryRouter>;
    const view = render(page(true));
    const modal = screen.getByRole('dialog',{name:'创建任务'});
    fireEvent.click(within(modal).getByRole('button',{name:'取消'}));
    fireEvent.click(within(modal).getByRole('button',{name:'关闭创建任务'}));
    fireEvent.click(modal);
    fireEvent(modal,new Event('cancel',{cancelable:true}));
    expect(onClose).toHaveBeenCalledTimes(4);
    view.rerender(page(false));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

it('Rituals 重新核对同一账号授权时保留草稿，授权撤销后移除草稿',async()=>{
  const brand='6fda585d42e1e842fcdc26a34888c3be';
  const application_id='rituals-price-audit';
  const app={...biore,application_id,name:'新品核价'};
  const brands=[{brand_id:brand,name:'Rituals',status:'ACTIVE',access_epoch:1,revision:1}];
  const route='/workspace/create?brand_id='+brand+'&module=P4&application_id='+application_id;
  const response={brand_id:brand,module_id:'P4',application_id,entry:'RITUALS_REVIEW',reason:'AVAILABLE'};
  vi.mocked(coreRequest).mockResolvedValue(response);
  const page=(loading:boolean)=><MemoryRouter initialEntries={[route]}><TaskLaunch brand={brand} employee="operator"
    apps={loading?[]:[app]} directory={{brands,loading,accessSnapshot:{}}}/></MemoryRouter>;
  vi.stubGlobal('fetch',vi.fn(async(path:string)=>Response.json({items:path.includes('pilot-shops')?
    [{shop_id:'sit-rituals-review',label:'合成店铺'}]:[]})));
  try{
    const view=render(page(false));
    const upload=await screen.findByLabelText('选择本期PDF');
    view.rerender(page(true));
    expect(screen.getByText(/已填写的内容会保留/)).toBeTruthy();
    expect(upload.closest('[inert]')).toBeTruthy();
    view.rerender(page(false));
    await waitFor(()=>expect(upload.closest('[inert]')).toBeNull());
    expect(screen.getByLabelText('选择本期PDF')).toBe(upload);
    vi.mocked(coreRequest).mockRejectedValue(new ApiError(403,'PERMISSION_DENIED'));
    view.rerender(page(false));
    await waitFor(()=>expect(upload.isConnected).toBe(false));
    expect(screen.queryByLabelText('选择本期PDF')).toBeNull();
  }finally{vi.unstubAllGlobals();}
});


describe('清仓配置工作台', () => {
  const brand = 'e4df136a99874a164cf5910e8f8921c9';
  const applicationId = 'p3-anf-hco-clearance-config';
  const clearance = {application_id:applicationId,module_id:'P3',name:'清仓配置',
    actions:['view'],active:true,revision:1};

  it('允许仅有查看权限的员工从配置工作台进入预览', async () => {
    vi.mocked(coreRequest).mockResolvedValue({brand_id:brand,module_id:'P3',application_id:applicationId,
      entry:'',reason:'NOT_RELEASED'});
    const {unmount} = render(<MemoryRouter><ApplicationWorkbench brand={brand} module="P3" apps={[clearance]}/></MemoryRouter>);
    expect(screen.getByRole('link',{name:'清仓配置预览'}).getAttribute('href'))
      .toContain('application_id='+applicationId);
    unmount();
    render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
      <TaskLaunch brand={brand} apps={[clearance]}/>
    </MemoryRouter>);
    expect(await screen.findByRole('heading',{name:'清仓配置预览'})).toBeTruthy();
    expect(screen.queryByRole('button',{name:'确认并冻结隔离任务'})).toBeNull();
  });

  it('合并预览展示来源及数量，并且无执行授权时不会开放冻结', async () => {
    vi.mocked(coreRequest).mockResolvedValue({brand_id:brand,module_id:'P3',application_id:applicationId,
      entry:'',reason:'NOT_RELEASED'});
    const digest = 'a'.repeat(64);
    const fetchMock = vi.spyOn(window,'fetch').mockResolvedValue(new Response(JSON.stringify({
      brand_id:brand,application_id:applicationId,mode:'merge',gender:'男',writes_performed:0,
      source:'SUPPLIED_SNAPSHOT',channel:'unex2',target_category:'1218 全部整合 男',
      member_count:1,members_sha256:digest,preview_sha256:digest,batches:[['KIC_1-1-1-1']],
      categories:[{id:'sample',name:'1201 新增 男',member_count:1}],duplicates:0,isolated_task_available:true,
    }),{status:200,headers:{'Content-Type':'application/json'}}));
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[clearance]}/>
      </MemoryRouter>);
      await screen.findByRole('heading',{name:'清仓配置预览'});
      fireEvent.change(screen.getByLabelText('配置类型'),{target:{value:'merge'}});
      fireEvent.change(screen.getByLabelText('分类日期'),{target:{value:'2026-12-18'}});
      fireEvent.change(screen.getByLabelText('来源分类快照'),{target:{value:'[]'}});
      fireEvent.click(screen.getByRole('button',{name:'生成配置预览'}));
      expect(await screen.findByText('合并来源 · 1 个分类 · 去重 0 件')).toBeTruthy();
      expect(screen.queryByRole('button',{name:'确认并冻结隔离任务'})).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('刷新后能按原编号读回隔离任务，结果未知时不重放写操作', async () => {
    const actor = 'fixture-user';
    const taskId = 'fixture-task';
    sessionStorage.setItem('clearance-isolation:'+actor+':'+brand+':task',taskId);
    vi.mocked(coreRequest).mockResolvedValue({brand_id:brand,module_id:'P3',application_id:applicationId,
      entry:'',reason:'NOT_RELEASED'});
    const fetchMock = vi.spyOn(window,'fetch').mockResolvedValue(new Response(JSON.stringify({
      task_id:taskId,brand_id:brand,application_id:applicationId,synthetic:true,writes_performed:0,
      state:'SIMULATED',revision:2,preview_sha256:'a'.repeat(64),receipt_sha256:'b'.repeat(64),
    }),{status:200,headers:{'Content-Type':'application/json'}}));
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','execute']}]} employee={actor}/>
      </MemoryRouter>);
      fireEvent.click(await screen.findByRole('button',{name:'读回原任务'}));
      expect(await screen.findByText(/隔离任务状态 SIMULATED/)).toBeTruthy();
      expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string))
        .toEqual({operation:'read',task_id:taskId});
      expect(fetchMock).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button',{name:'开始新的预览'}));
      expect(sessionStorage.getItem('clearance-isolation:'+actor+':'+brand+':task')).toBeNull();
    } finally {
      fetchMock.mockRestore();
      sessionStorage.clear();
    }
  });

  it('服务端拒绝访问时不显示清仓预览入口', async () => {
    vi.mocked(coreRequest).mockRejectedValue(new ApiError(404,'RESOURCE_NOT_FOUND'));
    render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
      <TaskLaunch brand={brand} apps={[clearance]}/>
    </MemoryRouter>);
    expect((await screen.findByRole('alert')).textContent).toContain('当前账号无权');
    expect(screen.queryByRole('heading',{name:'清仓配置预览'})).toBeNull();
  });
});

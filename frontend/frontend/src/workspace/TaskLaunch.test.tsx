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
  const collected = {collection_id:'source-fixture',employee_id:'fixture-user',brand_id:brand,shop_id:'ANF0S01',
    resource_id:'b'.repeat(32),resource_generation:2,gender:'男',category_date:'2026-12-18',
    expires_at:'2040-01-01T00:00:00Z',state:'COMPLETED'};
  const collection = {collection_id:collected.collection_id,execution_scope:{shop_id:collected.shop_id,
    resource_id:collected.resource_id,resource_generation:collected.resource_generation}};
  async function readCollected() {
    fireEvent.change(screen.getByLabelText('采集编号'),{target:{value:collected.collection_id}});
    fireEvent.click(screen.getByRole('button',{name:'读回采集状态'}));
    await screen.findByText(/采集状态：已完成/);
  }

  beforeEach(() => {
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), {
      locks:{request:async (_name:string, _options:unknown, callback:(lock:object)=>Promise<void>)=>callback({})},
    }));
  });
  afterEach(() => {
    for (const key of Object.keys(localStorage)) if (key.startsWith('clearance-isolation:')) localStorage.removeItem(key);
    vi.unstubAllGlobals();
  });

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

  it('清仓授权重新核对成功后保留已填写内容', async () => {
    let finishRecheck!: (value:unknown)=>void;
    vi.mocked(coreRequest).mockResolvedValueOnce({brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'})
      .mockReturnValueOnce(new Promise(resolve=>{finishRecheck=resolve;}));
    const scope={brand_id:brand,name:'fixture',status:'ACTIVE'} as never;
    const first={}; const second={};
    const content=(snapshot:object)=><MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
      <TaskLaunch brand={brand} apps={[clearance]} employee="fixture-user" directory={{brands:[scope],accessSnapshot:snapshot}}/>
    </MemoryRouter>;
    const {rerender}=render(content(first));
    await screen.findByRole('heading',{name:'清仓配置预览'});
    fireEvent.change(screen.getByLabelText('分类日期'),{target:{value:'2026-12-18'}});
    rerender(content(second));
    expect(screen.queryByRole('heading',{name:'清仓配置预览'})).toBeNull();
    expect(screen.getByLabelText('分类日期').closest('[inert]')).toBeTruthy();
    expect(screen.getByText(/正在核对清仓配置授权，已填写/)).toBeTruthy();
    finishRecheck({brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    await screen.findByRole('heading',{name:'清仓配置预览'});
    expect((screen.getByLabelText('分类日期') as HTMLInputElement).value).toBe('2026-12-18');
  });

  it('授权撤销后移除草稿，重新授权不会复用原草稿', async () => {
    const entry={brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'};
    vi.mocked(coreRequest).mockResolvedValueOnce(entry).mockRejectedValueOnce(new ApiError(403,'PERMISSION_DENIED')).mockResolvedValueOnce(entry);
    const scope={brand_id:brand,name:'fixture',status:'ACTIVE'} as never;
    const content=(snapshot:object)=><MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
      <TaskLaunch brand={brand} apps={[clearance]} employee="fixture-user" directory={{brands:[scope],accessSnapshot:snapshot}}/>
    </MemoryRouter>;
    const {rerender}=render(content({}));
    const field=await screen.findByLabelText('分类日期');
    fireEvent.change(field,{target:{value:'2026-12-18'}});
    rerender(content({}));
    expect((await screen.findByRole('alert')).textContent).toContain('当前账号无权');
    expect(field.isConnected).toBe(false);
    rerender(content({}));
    await screen.findByRole('heading',{name:'清仓配置预览'});
    expect((screen.getByLabelText('分类日期') as HTMLInputElement).value).toBe('');
  });

  it('上传途中重新核对授权时中止请求并保留编号，不重复上传', async () => {
    const actor='fixture-user';
    const entry={brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'};
    let finishUpload!: (value:unknown)=>void;
    let finishRecheck!: (value:unknown)=>void;
    vi.mocked(coreRequest).mockResolvedValueOnce(entry)
      .mockReturnValueOnce(new Promise(resolve=>{finishUpload=resolve;}))
      .mockReturnValueOnce(new Promise(resolve=>{finishRecheck=resolve;}));
    const scope={brand_id:brand,name:'fixture',status:'ACTIVE'} as never;
    const app={...clearance,actions:['view','file.upload','file.metadata.read','file.download']};
    const content=(snapshot:object)=><MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
      <TaskLaunch brand={brand} apps={[app]} employee={actor} directory={{brands:[scope],accessSnapshot:snapshot}}/>
    </MemoryRouter>;
    const fetchMock=vi.spyOn(window,'fetch');
    try {
      const {rerender}=render(content({}));
      await screen.findByRole('heading',{name:'清仓配置预览'});
      fireEvent.change(screen.getByLabelText('分类日期'),{target:{value:'2026-12-18'}});
      fireEvent.change(screen.getByLabelText('价格原表'),{target:{files:[new File(['fixture'],'fixture.xlsx')]}});
      fireEvent.click(screen.getByRole('button',{name:'生成配置预览'}));
      await waitFor(()=>expect(vi.mocked(coreRequest).mock.calls.some(([path])=>path==='/files')).toBe(true));
      const upload=vi.mocked(coreRequest).mock.calls.find(([path])=>path==='/files');
      const signal=upload?.[1]?.signal as AbortSignal;
      const id=localStorage.getItem('clearance-isolation:'+actor+':'+brand+':upload');
      expect(id).toBeTruthy();
      rerender(content({}));
      expect(signal.aborted).toBe(true);
      finishUpload({file_id:'fixture-file',sha256:'a'.repeat(64),size:7,brand_id:brand,module_id:'P3',application_id:applicationId});
      finishRecheck(entry);
      await screen.findByRole('heading',{name:'清仓配置预览'});
      await waitFor(()=>expect((screen.getByLabelText('分类日期') as HTMLInputElement).value).toBe('2026-12-18'));
      expect(localStorage.getItem('clearance-isolation:'+actor+':'+brand+':upload')).toBe(id);
      expect(vi.mocked(coreRequest).mock.calls.filter(([path])=>path==='/files')).toHaveLength(1);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { fetchMock.mockRestore(); }
  });

  it('冻结途中重新核对授权时保留原任务编号并要求读回', async () => {
    const actor='fixture-user'; const digest='a'.repeat(64);
    const entry={brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'};
    let finishRecheck!: (value:unknown)=>void;
    let finishFreeze!: (value:Response)=>void;
    vi.mocked(coreRequest).mockResolvedValueOnce(entry).mockResolvedValueOnce(collected).mockReturnValueOnce(new Promise(resolve=>{finishRecheck=resolve;}));
    const scope={brand_id:brand,name:'fixture',status:'ACTIVE'} as never;
    const app={...clearance,actions:['view','execute']};
    const content=(snapshot:object)=><MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
      <TaskLaunch brand={brand} apps={[app]} employee={actor} directory={{brands:[scope],accessSnapshot:snapshot}}/>
    </MemoryRouter>;
    const fetchMock=vi.spyOn(window,'fetch').mockResolvedValueOnce(Response.json({
      brand_id:brand,application_id:applicationId,mode:'merge',gender:'男',writes_performed:0,
      source:'CORE_COLLECTION',collection,channel:'unex2',target_category:'1218 全部整合 男',member_count:1,
      members_sha256:digest,preview_sha256:digest,batches:[['KIC_1-1-1-1']],isolated_task_available:true,
    })).mockReturnValueOnce(new Promise(resolve=>{finishFreeze=resolve;}));
    try {
      const {rerender}=render(content({}));
      await screen.findByRole('heading',{name:'清仓配置预览'});
      fireEvent.change(screen.getByLabelText('配置类型'),{target:{value:'merge'}});
      fireEvent.change(screen.getByLabelText('分类日期'),{target:{value:'2026-12-18'}});
      await readCollected();
      fireEvent.click(screen.getByRole('button',{name:'生成配置预览'}));
      fireEvent.click(await screen.findByRole('button',{name:'确认并冻结隔离任务'}));
      await waitFor(()=>expect(fetchMock).toHaveBeenCalledTimes(2));
      const id=localStorage.getItem('clearance-isolation:'+actor+':'+brand+':task');
      const signal=fetchMock.mock.calls[1][1]?.signal as AbortSignal;
      expect(id).toBeTruthy();
      rerender(content({}));
      expect(signal.aborted).toBe(true);
      finishFreeze(Response.json({task_id:id,revision:1,preview_sha256:digest,application_id:applicationId,brand_id:brand,state:'FROZEN',synthetic:true,writes_performed:0}));
      finishRecheck(entry);
      await screen.findByRole('heading',{name:'清仓配置预览'});
      expect(localStorage.getItem('clearance-isolation:'+actor+':'+brand+':task')).toBe(id);
      expect(screen.getByRole('button',{name:'读回原任务'})).toBeTruthy();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally { fetchMock.mockRestore(); }
  });

  it('合并预览展示来源及数量，并且无执行授权时不会开放冻结', async () => {
    vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/clearance-source-collections/') ? collected :
      {brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    const digest = 'a'.repeat(64);
    const fetchMock = vi.spyOn(window,'fetch').mockResolvedValue(new Response(JSON.stringify({
      brand_id:brand,application_id:applicationId,mode:'merge',gender:'男',writes_performed:0,
      source:'CORE_COLLECTION',collection,channel:'unex2',target_category:'1218 全部整合 男',
      member_count:1,members_sha256:digest,preview_sha256:digest,batches:[['KIC_1-1-1-1']],
      categories:[{id:'sample',name:'1201 新增 男',member_count:1}],duplicates:0,isolated_task_available:true,
    }),{status:200,headers:{'Content-Type':'application/json'}}));
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[clearance]} employee="fixture-user"/>
      </MemoryRouter>);
      await screen.findByRole('heading',{name:'清仓配置预览'});
      fireEvent.change(screen.getByLabelText('配置类型'),{target:{value:'merge'}});
      fireEvent.change(screen.getByLabelText('分类日期'),{target:{value:'2026-12-18'}});
      await readCollected();
      fireEvent.click(screen.getByRole('button',{name:'生成配置预览'}));
      expect(await screen.findByText('合并来源 · 1 个分类 · 去重 0 件')).toBeTruthy();
      expect(screen.queryByRole('button',{name:'确认并冻结隔离任务'})).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('创建本人设备来源采集，完成前不允许预览', async () => {
    vi.mocked(coreRequest).mockImplementation(async path=>path==='/me/device-bindings?client=chrome' ? {items:[{
      employee_id:'fixture-user',binding_id:'c'.repeat(32),resource_id:collected.resource_id,resource_generation:2,
      device_name:'工作电脑',client:'chrome',expires_at:'2040-01-01T00:00:00Z',revoked:false,redeemed:true},{
      employee_id:'fixture-user',binding_id:'d'.repeat(32),resource_id:'e'.repeat(32),resource_generation:1,
      device_name:'旧员工机',expires_at:'2040-01-01T00:00:00Z',revoked:false,redeemed:true}]} :
      path==='/me/clearance-source-collections' ? {...collected,state:'READY'} :
      {brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
      <TaskLaunch brand={brand} apps={[clearance]} employee="fixture-user"/>
    </MemoryRouter>);
    await screen.findByRole('heading',{name:'清仓配置预览'});
    fireEvent.change(screen.getByLabelText('配置类型'),{target:{value:'merge'}});
    fireEvent.change(screen.getByLabelText('分类日期'),{target:{value:'2026-12-18'}});
    fireEvent.click(screen.getByRole('button',{name:'读取本人浏览器'}));
    await screen.findByRole('option',{name:'工作电脑'});
    expect(screen.queryByRole('option',{name:'旧员工机'})).toBeNull();
    expect(vi.mocked(coreRequest).mock.calls.some(([path])=>path==='/me/device-bindings?client=chrome')).toBe(true);
    fireEvent.click(screen.getByRole('button',{name:'创建来源采集'}));
    await screen.findByText(/采集状态：等待插件领取/);
    expect((screen.getByRole('button',{name:'生成配置预览'}) as HTMLButtonElement).disabled).toBe(true);
    const create=vi.mocked(coreRequest).mock.calls.find(([path])=>path==='/me/clearance-source-collections');
    expect(create?.[1]?.body).toEqual({brand_id:brand,shop_id:'ANF0S01',resource_id:collected.resource_id,
      resource_generation:2,gender:'男',category_date:'2026-12-18'});
  });

  it('来源采集只传递原采集编号，插件未就绪时不冒充采集成功', async () => {
    vi.mocked(coreRequest).mockImplementation(async path=>path==='/me/device-bindings?client=chrome' ? {items:[{
      employee_id:'fixture-user',binding_id:'c'.repeat(32),resource_id:collected.resource_id,resource_generation:2,
      device_name:'工作浏览器',client:'chrome',expires_at:'2040-01-01T00:00:00Z',revoked:false,redeemed:true}]} :
      path==='/me/clearance-source-collections' ? {...collected,state:'READY'} :
      {brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    const post=vi.spyOn(window,'postMessage').mockImplementation((message:unknown)=>{
      const input=message as {requestId:string};
      queueMicrotask(()=>window.dispatchEvent(new MessageEvent('message',{source:window,origin:window.location.origin,
        data:{type:'OPS_CLEARANCE_SOURCE_RESULT_V1',requestId:input.requestId,state:'unavailable'}})));
    });
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[clearance]} employee="fixture-user"/>
      </MemoryRouter>);
      await screen.findByRole('heading',{name:'清仓配置预览'});
      fireEvent.change(screen.getByLabelText('配置类型'),{target:{value:'merge'}});
      fireEvent.change(screen.getByLabelText('分类日期'),{target:{value:'2026-12-18'}});
      fireEvent.click(screen.getByRole('button',{name:'读取本人浏览器'}));
      await screen.findByRole('option',{name:'工作浏览器'});
      fireEvent.click(screen.getByRole('button',{name:'创建来源采集'}));
      fireEvent.click(await screen.findByRole('button',{name:'连接插件采集来源'}));
      expect(await screen.findByText('插件当前无法采集，请核对插件和当前店铺。')).toBeTruthy();
      expect(post).toHaveBeenCalledWith({type:'OPS_CLEARANCE_SOURCE_V1',requestId:expect.stringMatching(/^[a-f0-9]{32}$/),
        brand_id:brand,collection_id:collected.collection_id},window.location.origin);
      expect((screen.getByRole('button',{name:'生成配置预览'}) as HTMLButtonElement).disabled).toBe(true);
    } finally {post.mockRestore();}
  });

  it('冻结员工机任务时绑定本人电脑和目标店铺，默认没有提交按钮', async () => {
    const actor='fixture-user', digest='a'.repeat(64), device='b'.repeat(32);
    vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/clearance-source-collections/') ? collected : path==='/me/device-bindings?client=chrome'
      ? {items:[{employee_id:actor,binding_id:'c'.repeat(32),resource_id:device,resource_generation:2,
        device_name:'工作电脑',client:'chrome',expires_at:'2040-01-01T00:00:00Z',revoked:false,redeemed:true}]}
      : path.startsWith('/service-task-bindings/') ? {binding_id:'d'.repeat(64),state:'ACTIVE',revision:1}
      : {brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    let frozen:Record<string,unknown>|undefined;
    const fetchMock=vi.spyOn(window,'fetch').mockImplementation(async (_url,options)=>{
      const body=JSON.parse(String(options?.body));
      if (!body.operation) return Response.json({brand_id:brand,application_id:applicationId,mode:'merge',gender:'男',writes_performed:0,
        source:'CORE_COLLECTION',collection,channel:'unex2',target_category:'1218 全部整合 男',member_count:1,
        members_sha256:digest,preview_sha256:digest,batches:[['KIC_1-1-1-1']],isolated_task_available:true});
      if (body.operation==='prepare') return Response.json({task_id:body.task_id,brand_id:brand,application_id:applicationId,
        preview_sha256:digest,binding_id:'d'.repeat(64),binding_state:'PENDING',binding_revision:0});
      frozen=body;
      return Response.json({task_id:body.task_id,brand_id:brand,application_id:applicationId,synthetic:true,writes_performed:0,
        state:'FROZEN',revision:1,preview_sha256:digest,execution_scope:body.execution_scope});
    });
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','execute']}]} employee={actor}/>
      </MemoryRouter>);
      await screen.findByRole('heading',{name:'清仓配置预览'});
      fireEvent.change(screen.getByLabelText('配置类型'),{target:{value:'merge'}});
      fireEvent.change(screen.getByLabelText('分类日期'),{target:{value:'2026-12-18'}});
      await readCollected();
      fireEvent.click(screen.getByRole('button',{name:'生成配置预览'}));
      fireEvent.click(await screen.findByRole('button',{name:'冻结插件任务范围'}));
      expect(await screen.findByText('插件任务范围已冻结。')).toBeTruthy();
      expect(frozen?.execution_scope).toEqual({shop_id:'ANF0S01',resource_id:device,resource_generation:2});
      expect(screen.queryByRole('button',{name:'执行隔离验证'})).toBeNull();
      fireEvent.click(screen.getByRole('button',{name:'登记隔离任务'}));
      fireEvent.click(await screen.findByRole('button',{name:'确认绑定原任务'}));
      expect(await screen.findByText(/任务绑定状态：ACTIVE/)).toBeTruthy();
      expect(screen.queryByRole('button',{name:'提交给本人插件'})).toBeNull();
      expect(vi.mocked(coreRequest).mock.calls.some(([path,options])=>path.startsWith('/service-task-bindings/') && options?.method==='PUT')).toBe(true);
      expect(localStorage.getItem('clearance-isolation:'+actor+':'+brand+':binding')).toBeNull();
    } finally { fetchMock.mockRestore(); }
  });

  it('员工机提交响应丢失后按原任务读回执行编号', async () => {
    const actor='fixture-user', taskId='fixture-task', key='clearance-isolation:'+actor+':'+brand;
    localStorage.setItem(key+':task',taskId);
    let submitted=false;
    vi.mocked(coreRequest).mockImplementation(async path=>{
      if (path===`/me/clearance-tasks/${taskId}/execution`) {
        submitted=true;
        throw Error('connection lost');
      }
      if (path.startsWith('/me/clearance-tasks/')) {
        return {task_id:taskId,state:'ACTIVE',binding_id:'d'.repeat(64),revision:1,execution_enabled:true,
          ...(submitted ? {execution:{execution_id:'original-execution',task_id:taskId,source_application:'ops-p3-config',
            dispatch_state:'CLAIMED',revision:2}} : {})};
      }
      return {brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'};
    });
    const fetchMock=vi.spyOn(window,'fetch').mockImplementation(async ()=>Response.json({
      task_id:taskId,brand_id:brand,application_id:applicationId,synthetic:false,writes_performed:0,
      state:'FROZEN',revision:1,preview_sha256:'a'.repeat(64),
      execution_scope:{shop_id:'ANF0S01',resource_id:'b'.repeat(32),resource_generation:2},
    }));
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','execute']}]} employee={actor}/>
      </MemoryRouter>);
      fireEvent.click(await screen.findByRole('button',{name:'读回原任务'}));
      fireEvent.click(await screen.findByRole('button',{name:'核对任务绑定状态'}));
      fireEvent.click(await screen.findByRole('button',{name:'提交给本人插件'}));
      await screen.findByText('提交结果待核对，请读回原任务。');
      expect(localStorage.getItem(key+':execution')).toBe(taskId);
      expect(screen.queryByRole('button',{name:'提交给本人插件'})).toBeNull();
      fireEvent.click(screen.getByRole('button',{name:'核对任务绑定状态'}));
      await screen.findByText('插件已领取 · 执行编号 original-execution');
      expect(localStorage.getItem(key+':execution')).toBeNull();
      expect(vi.mocked(coreRequest).mock.calls.filter(([path])=>path.endsWith('/execution'))).toHaveLength(1);
    } finally { fetchMock.mockRestore(); localStorage.clear(); }
  });

  it('仅向插件传递原任务与执行编号，并显示未就绪状态', async () => {
    const actor='fixture-user', taskId='fixture-task', key='clearance-isolation:'+actor+':'+brand;
    localStorage.setItem(key+':task',taskId);
    vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/clearance-tasks/')
      ? {task_id:taskId,state:'ACTIVE',binding_id:'d'.repeat(64),revision:1,execution_enabled:true,
        execution:{execution_id:'original-execution',task_id:taskId,source_application:'ops-p3-config',dispatch_state:'QUEUED',revision:1}}
      : {brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    const fetchMock=vi.spyOn(window,'fetch').mockResolvedValue(Response.json({task_id:taskId,brand_id:brand,
      application_id:applicationId,synthetic:false,writes_performed:0,state:'FROZEN',revision:1,preview_sha256:'a'.repeat(64),
      execution_scope:{shop_id:'ANF0S01',resource_id:'b'.repeat(32),resource_generation:2}}));
    const post=vi.spyOn(window,'postMessage').mockImplementation((message:unknown)=>{
      const input=message as {requestId:string};
      queueMicrotask(()=>window.dispatchEvent(new MessageEvent('message',{source:window,origin:window.location.origin,
        data:{type:'OPS_CLEARANCE_RESULT_V1',requestId:input.requestId,state:'unavailable'}})));
    });
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','execute']}]} employee={actor}/>
      </MemoryRouter>);
      fireEvent.click(await screen.findByRole('button',{name:'读回原任务'}));
      fireEvent.click(await screen.findByRole('button',{name:'核对任务绑定状态'}));
      fireEvent.click(await screen.findByRole('button',{name:'连接插件处理原任务'}));
      expect(await screen.findByText('插件当前无法执行，请核对插件和当前店铺。')).toBeTruthy();
      expect(post).toHaveBeenCalledWith({type:'OPS_CLEARANCE_START_V1',requestId:expect.stringMatching(/^[a-f0-9]{32}$/),
        brand_id:brand,task_id:taskId,execution_id:'original-execution'},window.location.origin);
      expect(vi.mocked(coreRequest).mock.calls.some(([path,options])=>path.endsWith('/execution') && options?.method==='POST')).toBe(false);
    } finally {post.mockRestore();fetchMock.mockRestore();localStorage.clear();}
  });

  it.each([['RUNNING',true,'租约已过期，结果待核对'],['OUTCOME_UNKNOWN',undefined,'结果待核对']])(
    '原任务读回 %s 时提示核对且不能重新提交', async (state,leaseExpired,label) => {
    const actor='fixture-user', taskId='fixture-task', key='clearance-isolation:'+actor+':'+brand;
    localStorage.setItem(key+':task',taskId);
    vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/clearance-tasks/')
      ? {task_id:taskId,state:'ACTIVE',binding_id:'d'.repeat(64),revision:1,execution_enabled:true,
        execution:{execution_id:'original-execution',task_id:taskId,source_application:'ops-p3-config',
          dispatch_state:state,revision:4,lease_expired:leaseExpired}}
      : {brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    const fetchMock=vi.spyOn(window,'fetch').mockResolvedValue(Response.json({
      task_id:taskId,brand_id:brand,application_id:applicationId,synthetic:false,writes_performed:0,
      state:'FROZEN',revision:1,preview_sha256:'a'.repeat(64),
      execution_scope:{shop_id:'ANF0S01',resource_id:'b'.repeat(32),resource_generation:2},
    }));
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','execute']}]} employee={actor}/>
      </MemoryRouter>);
      fireEvent.click(await screen.findByRole('button',{name:'读回原任务'}));
      fireEvent.click(await screen.findByRole('button',{name:'核对任务绑定状态'}));
      expect(await screen.findByText(label+' · 执行编号 original-execution')).toBeTruthy();
      expect(screen.queryByRole('button',{name:'提交给本人插件'})).toBeNull();
      expect(screen.getByRole('button',{name:'通过插件核对原回执'})).toBeTruthy();
    } finally { fetchMock.mockRestore(); localStorage.clear(); }
  });

  it('原任务绑定过期后本人可重新确认绑定', async () => {
    const actor='fixture-user', taskId='fixture-task', key='clearance-isolation:'+actor+':'+brand;
    localStorage.setItem(key+':task',taskId);
    vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/clearance-tasks/')
      ? {task_id:taskId,state:'EXPIRED',binding_id:'d'.repeat(64),revision:1}
      : path.startsWith('/service-task-bindings/') ? {binding_id:'d'.repeat(64),state:'ACTIVE',revision:2}
      : {brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    const fetchMock=vi.spyOn(window,'fetch').mockImplementation(async ()=>Response.json({
      task_id:taskId,brand_id:brand,application_id:applicationId,synthetic:false,writes_performed:0,
      state:'FROZEN',revision:1,preview_sha256:'a'.repeat(64),
      execution_scope:{shop_id:'ANF0S01',resource_id:'b'.repeat(32),resource_generation:2},
    }));
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','execute']}]} employee={actor}/>
      </MemoryRouter>);
      fireEvent.click(await screen.findByRole('button',{name:'读回原任务'}));
      fireEvent.click(await screen.findByRole('button',{name:'核对任务绑定状态'}));
      fireEvent.click(await screen.findByRole('button',{name:'续期原任务绑定'}));
      expect(await screen.findByText(/任务绑定状态：ACTIVE/)).toBeTruthy();
      expect(localStorage.getItem(key+':binding')).toBeNull();
      expect(vi.mocked(coreRequest).mock.calls.filter(([path])=>path.startsWith('/service-task-bindings/'))).toHaveLength(1);
    } finally { fetchMock.mockRestore(); localStorage.clear(); }
  });

  it('完成后保存原任务并允许开始新预览，还能再次读回原任务', async () => {
    const actor='fixture-user', taskId='fixture-task', key='clearance-isolation:'+actor+':'+brand;
    localStorage.setItem(key+':task',taskId);
    vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/clearance-tasks/')
      ? {task_id:taskId,state:'ACTIVE',binding_id:'d'.repeat(64),revision:1,execution_enabled:true,
        execution:{execution_id:'original-execution',task_id:taskId,source_application:'ops-p3-config',
          dispatch_state:'EXECUTION_COMPLETED',revision:4,result_ref:'owned-category',sync:'人工确认，非程序验证'}}
      : {brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    const fetchMock=vi.spyOn(window,'fetch').mockImplementation(async ()=>Response.json({
      task_id:taskId,brand_id:brand,application_id:applicationId,synthetic:false,writes_performed:0,
      state:'FROZEN',revision:1,preview_sha256:'a'.repeat(64),
      execution_scope:{shop_id:'ANF0S01',resource_id:'b'.repeat(32),resource_generation:2},
    }));
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','execute','rollback']}]} employee={actor}/>
      </MemoryRouter>);
      fireEvent.click(await screen.findByRole('button',{name:'读回原任务'}));
      expect(await screen.findByText(/请核对执行回执/)).toBeTruthy();
      expect(screen.queryByText(/未写入 Pioneer/)).toBeNull();
      fireEvent.click(await screen.findByRole('button',{name:'核对任务绑定状态'}));
      localStorage.setItem(key+':history','invalid');
      fireEvent.click(await screen.findByRole('button',{name:'保存原任务并开始新预览'}));
      expect(await screen.findByText('历史任务记录无法核对，请保留当前任务。')).toBeTruthy();
      expect(localStorage.getItem(key+':task')).toBe(taskId);
      localStorage.removeItem(key+':history');
      fireEvent.click(await screen.findByRole('button',{name:'保存原任务并开始新预览'}));
      await screen.findByText('已完成的原任务');
      expect(localStorage.getItem(key+':task')).toBeNull();
      expect(JSON.parse(localStorage.getItem(key+':history')||'[]')).toEqual([taskId]);
      expect((screen.getByLabelText('配置类型') as HTMLSelectElement).disabled).toBe(false);
      fireEvent.click(screen.getByRole('button',{name:'读回此任务'}));
      fireEvent.click(await screen.findByRole('button',{name:'读回原任务'}));
      fireEvent.click(await screen.findByRole('button',{name:'核对任务绑定状态'}));
      expect(await screen.findByText('执行完成 · 执行编号 original-execution')).toBeTruthy();
    } finally { fetchMock.mockRestore(); localStorage.clear(); }
  });

  it.each([['prepare','NOT_FOUND'],['bind','PENDING'],['bind','EXPIRED']])('绑定 %s 结果未知时读回 %s 不重放', async (operation,state) => {
    const actor='fixture-user', taskId='fixture-task', key='clearance-isolation:'+actor+':'+brand;
    localStorage.setItem(key+':task',taskId);
    localStorage.setItem(key+':binding',taskId+':'+operation);
    vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/clearance-tasks/')
      ? {task_id:taskId,state,...(state!=='NOT_FOUND'?{binding_id:'d'.repeat(64),revision:0}:{})}
      : {brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    const fetchMock=vi.spyOn(window,'fetch').mockResolvedValue(Response.json({
      task_id:taskId,brand_id:brand,application_id:applicationId,synthetic:true,writes_performed:0,
      state:'FROZEN',revision:1,preview_sha256:'a'.repeat(64),
      execution_scope:{shop_id:'synthetic-shop',resource_id:'b'.repeat(32),resource_generation:2},
    }));
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','execute']}]} employee={actor}/>
      </MemoryRouter>);
      fireEvent.click(await screen.findByRole('button',{name:'读回原任务'}));
      fireEvent.click(await screen.findByRole('button',{name:'核对任务绑定状态'}));
      expect(await screen.findByText(new RegExp('任务绑定状态：'+state))).toBeTruthy();
      expect(screen.queryByRole('button',{name:'登记隔离任务'})).toBeNull();
      expect(screen.queryByRole('button',{name:'确认绑定原任务'})).toBeNull();
      expect(screen.queryByRole('button',{name:'续期原任务绑定'})).toBeNull();
      expect(localStorage.getItem(key+':binding')).toBe(taskId+':'+operation);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { fetchMock.mockRestore(); localStorage.clear(); }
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
      let finishRollback!: (response:Response)=>void;
      fetchMock.mockReturnValueOnce(new Promise<Response>(resolve=>{finishRollback=resolve;}));
      fireEvent.click(screen.getByRole('button',{name:'继续核对隔离回滚'}));
      fireEvent.click(screen.getByRole('button',{name:'继续核对隔离回滚'}));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      finishRollback(new Response(JSON.stringify({
        task_id:taskId,brand_id:brand,application_id:applicationId,synthetic:true,writes_performed:0,
        state:'SIMULATED_ROLLBACK',revision:3,preview_sha256:'a'.repeat(64),receipt_sha256:'c'.repeat(64),
      }),{status:200}));
      await screen.findByText(/隔离任务状态 SIMULATED_ROLLBACK/);
      expect(JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string)).toEqual({
        operation:'rollback',task_id:taskId,preview_sha256:'a'.repeat(64),expected_revision:2,
      });
      fireEvent.click(screen.getByRole('button',{name:'开始新的预览'}));
      expect(sessionStorage.getItem('clearance-isolation:'+actor+':'+brand+':task')).toBeNull();
    } finally {
      fetchMock.mockRestore();
      sessionStorage.clear();
    }
  });

  it('原任务不可见时保留编号并阻止重复提交', async () => {
    const actor = 'fixture-user';
    const key = 'clearance-isolation:'+actor+':'+brand+':task';
    sessionStorage.setItem(key,'missing-task');
    vi.mocked(coreRequest).mockResolvedValue({brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    const fetchMock = vi.spyOn(window,'fetch').mockResolvedValue(new Response('',{status:404}));
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','execute']}]} employee={actor}/>
      </MemoryRouter>);
      fireEvent.click(await screen.findByRole('button',{name:'读回原任务'}));
      await screen.findByText(/未找到原任务或当前账号无权读取/);
      expect(sessionStorage.getItem(key)).toBe('missing-task');
      expect((screen.getByRole('button',{name:'生成配置预览'}) as HTMLButtonElement).disabled).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
      sessionStorage.removeItem(key);
    }
  });

  it.each([false,true])('恢复原文件后检查共享编号变化（变化：%s）', async changed => {
    const actor = 'fixture-user';
    const operationId = '3815bf29-1fa0-4896-9cbd-9e254f970768';
    const fileId = 'fixture-file';
    const digest = 'a'.repeat(64);
    vi.stubEnv('VITE_CORE_OPERATION_RECEIPTS','true');
    vi.stubEnv('VITE_CORE_OPERATION_RECEIPT_UPLOADS','true');
    sessionStorage.setItem('clearance-isolation:'+actor+':'+brand+':upload',operationId);
    const uploadReceipt = {operation_id:operationId,operation_type:'file.upload',state:'COMMITTED',
      acknowledgement_state:'UNACKNOWLEDGED',acknowledgement_mode:null,available_acknowledgement_mode:'OBJECT_VERIFIED',
      acknowledgement_reason:null,acknowledged_at:null,acknowledged_by:null,created_at:'2026-12-18T00:00:00Z',
      updated_at:'2026-12-18T00:00:00Z',result_ref:{type:'file',id:fileId,brand_id:brand,module_id:'P3',application_id:applicationId,version:1}};
    vi.mocked(coreRequest).mockImplementation(async (path) => {
      if (path.startsWith('/me/workbench-task-entry')) return {brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'};
      if (path === '/operations/'+operationId) return uploadReceipt;
      if (path === '/operations/'+operationId+'/acknowledgement') return {...uploadReceipt,acknowledgement_state:'ACKNOWLEDGED',
        acknowledgement_mode:'OBJECT_VERIFIED',available_acknowledgement_mode:null,acknowledgement_reason:'object verified',
        acknowledged_at:'2026-12-18T00:00:00Z',acknowledged_by:actor};
      if (path.startsWith('/files/'+fileId+'/metadata')) return {file_id:fileId,brand_id:brand,module_id:'P3',
        application_id:applicationId,sha256:digest,size:100,version:1,original_name:'fixture.xlsx'};
      if (path.endsWith('/access-authorizations')) return {file_id:fileId,authorization_id:'fixture-grant',expires_at:'2099-01-01T00:00:00Z'};
      throw Error('unexpected Core request '+path);
    });
    const fetchMock = vi.spyOn(window,'fetch').mockResolvedValue(new Response(JSON.stringify({brand_id:brand,
      application_id:applicationId,mode:'new',gender:'男',writes_performed:0,source:'CORE_FILE',channel:'unex2',
      target_category:'1218 新增 ANF 男装',member_count:1,members_sha256:digest,preview_sha256:digest,
      batches:[['KIC_1-1-1-1']],file:{file_id:fileId,sha256:digest}}),{status:200}));
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','file.upload','file.metadata.read','file.download']}]} employee={actor}/>
      </MemoryRouter>);
      fireEvent.click(await screen.findByRole('button',{name:'核对原上传回执'}));
      await screen.findByText('已核对原上传文件，可继续生成预览。');
      fireEvent.change(screen.getByLabelText('分类日期'),{target:{value:'2026-12-18'}});
      if (changed) localStorage.setItem('clearance-isolation:'+actor+':'+brand+':upload','5815bf29-1fa0-4896-9cbd-9e254f970768');
      fireEvent.click(screen.getByRole('button',{name:'生成配置预览'}));
      if (changed) {
        await screen.findByText(/发现编号冲突/);
        expect(fetchMock).not.toHaveBeenCalled();
        return;
      }
      await screen.findByText('预览完成');
      expect(vi.mocked(coreRequest).mock.calls.some(([path])=>path==='/files')).toBe(false);
      expect(sessionStorage.getItem('clearance-isolation:'+actor+':'+brand+':upload')).toBeNull();
    } finally {
      fetchMock.mockRestore();
      vi.unstubAllEnvs();
      sessionStorage.removeItem('clearance-isolation:'+actor+':'+brand+':upload');
    }
  });

  it('原上传回执不存在时保留操作编号，不允许重新上传', async () => {
    const actor = 'fixture-user';
    const operationId = '3815bf29-1fa0-4896-9cbd-9e254f970768';
    const key = 'clearance-isolation:'+actor+':'+brand+':upload';
    vi.stubEnv('VITE_CORE_OPERATION_RECEIPTS','true');
    vi.stubEnv('VITE_CORE_OPERATION_RECEIPT_UPLOADS','true');
    sessionStorage.setItem(key,operationId);
    vi.mocked(coreRequest).mockImplementation(async path => {
      if (path.startsWith('/me/workbench-task-entry')) return {brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'};
      throw new ApiError(404,'RESOURCE_NOT_FOUND');
    });
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','file.upload','file.metadata.read','file.download']}]} employee={actor}/>
      </MemoryRouter>);
      fireEvent.click(await screen.findByRole('button',{name:'核对原上传回执'}));
      await screen.findByText(/记录不存在或当前无权访问/);
      expect(sessionStorage.getItem(key)).toBe(operationId);
      expect((screen.getByRole('button',{name:'生成配置预览'}) as HTMLButtonElement).disabled).toBe(true);
      expect(vi.mocked(coreRequest).mock.calls.some(([path])=>path==='/files')).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      sessionStorage.removeItem(key);
    }
  });

  it('无法保存操作编号时不发起上传', async () => {
    const actor = 'fixture-user';
    vi.mocked(coreRequest).mockResolvedValue({brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    const storage = vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw new Error('storage unavailable');});
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','file.upload','file.metadata.read','file.download']}]} employee={actor}/>
      </MemoryRouter>);
      await screen.findByRole('heading',{name:'清仓配置预览'});
      fireEvent.change(screen.getByLabelText('分类日期'),{target:{value:'2026-12-18'}});
      fireEvent.change(screen.getByLabelText('价格原表'),{target:{files:[new File(['fixture'],'fixture.xlsx')]}});
      fireEvent.click(screen.getByRole('button',{name:'生成配置预览'}));
      await screen.findByText(/无法保存上传操作编号/);
      expect(vi.mocked(coreRequest).mock.calls.some(([path])=>path==='/files')).toBe(false);
    } finally {
      storage.mockRestore();
    }
  });

  it.each(['upload','task'])('共享与旧会话%s编号冲突时保留双方记录并阻止上传', async kind => {
    const actor='fixture-conflict'; const key='clearance-isolation:'+actor+':'+brand+':'+kind;
    localStorage.setItem(key,'shared-operation');
    sessionStorage.setItem(key,'legacy-operation');
    vi.mocked(coreRequest).mockResolvedValue({brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','file.upload','file.metadata.read','file.download']}]} employee={actor}/>
      </MemoryRouter>);
      await screen.findByRole('heading',{name:'清仓配置预览'});
      fireEvent.change(screen.getByLabelText('分类日期'),{target:{value:'2026-12-18'}});
      fireEvent.change(screen.getByLabelText('价格原表'),{target:{files:[new File(['fixture'],'fixture.xlsx')]}});
      fireEvent.click(screen.getByRole('button',{name:'生成配置预览'}));
      await screen.findByText(/发现编号冲突/);
      expect(vi.mocked(coreRequest).mock.calls.some(([path])=>path==='/files')).toBe(false);
      expect(localStorage.getItem(key)).toBe('shared-operation');
      expect(sessionStorage.getItem(key)).toBe('legacy-operation');
    } finally { sessionStorage.removeItem(key); }
  });

  it('无法读取共享操作记录时不发起上传', async () => {
    const actor = 'fixture-user';
    vi.mocked(coreRequest).mockResolvedValue({brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
      <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','file.upload','file.metadata.read','file.download']}]} employee={actor}/>
    </MemoryRouter>);
    await screen.findByRole('heading',{name:'清仓配置预览'});
    fireEvent.change(screen.getByLabelText('分类日期'),{target:{value:'2026-12-18'}});
    fireEvent.change(screen.getByLabelText('价格原表'),{target:{files:[new File(['fixture'],'fixture.xlsx')]}});
    const storage = vi.spyOn(Storage.prototype,'getItem').mockImplementation(()=>{throw new Error('storage unavailable');});
    try {
      fireEvent.click(screen.getByRole('button',{name:'生成配置预览'}));
      await screen.findByText(/无法读取原操作记录/);
      expect(vi.mocked(coreRequest).mock.calls.some(([path])=>path==='/files')).toBe(false);
    } finally {
      storage.mockRestore();
    }
  });

  it('无法保存任务编号时不发起冻结', async () => {
    const digest = 'a'.repeat(64);
    vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/clearance-source-collections/') ? collected :
      {brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    const fetchMock = vi.spyOn(window,'fetch').mockResolvedValue(new Response(JSON.stringify({
      brand_id:brand,application_id:applicationId,mode:'merge',gender:'男',writes_performed:0,
      source:'CORE_COLLECTION',collection,channel:'unex2',target_category:'1218 全部整合 男',member_count:1,
      members_sha256:digest,preview_sha256:digest,batches:[['KIC_1-1-1-1']],isolated_task_available:true,
    }),{status:200}));
    const storage = vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw new Error('storage unavailable');});
    try {
      render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
        <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','execute']}]} employee="fixture-user"/>
      </MemoryRouter>);
      await screen.findByRole('heading',{name:'清仓配置预览'});
      fireEvent.change(screen.getByLabelText('配置类型'),{target:{value:'merge'}});
      fireEvent.change(screen.getByLabelText('分类日期'),{target:{value:'2026-12-18'}});
      await readCollected();
      fireEvent.click(screen.getByRole('button',{name:'生成配置预览'}));
      fireEvent.click(await screen.findByRole('button',{name:'确认并冻结隔离任务'}));
      await screen.findByText(/无法保存任务编号/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      storage.mockRestore();
      fetchMock.mockRestore();
    }
  });

  it('其他标签已有未解决上传时保留原编号，不发起新上传', async () => {
    const actor='fixture-user';
    const operationId='3815bf29-1fa0-4896-9cbd-9e254f970768';
    vi.mocked(coreRequest).mockResolvedValue({brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
      <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','file.upload','file.metadata.read','file.download']}]} employee={actor}/>
    </MemoryRouter>);
    await screen.findByRole('heading',{name:'清仓配置预览'});
    fireEvent.change(screen.getByLabelText('分类日期'),{target:{value:'2026-12-18'}});
    fireEvent.change(screen.getByLabelText('价格原表'),{target:{files:[new File(['fixture'],'fixture.xlsx')]}});
    localStorage.setItem('clearance-isolation:'+actor+':'+brand+':upload',operationId);
    fireEvent.click(screen.getByRole('button',{name:'生成配置预览'}));
    await screen.findByText(new RegExp(operationId));
    expect(vi.mocked(coreRequest).mock.calls.some(([path])=>path==='/files')).toBe(false);
  });

  it('同范围两个页面同时上传时只允许一个请求', async () => {
    let held=false;
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), {locks:{request:async (_name:string,_options:unknown,callback:(lock:object|null)=>Promise<void>)=>{
      if (held) return callback(null);
      held=true;
      try { await callback({}); } finally { held=false; }
    }}}));
    vi.mocked(coreRequest).mockImplementation(async path => {
      if (path.startsWith('/me/workbench-task-entry')) return {brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'};
      if (path==='/files') return new Promise(()=>{});
      throw Error('unexpected request');
    });
    const view=()=> <MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
      <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','file.upload','file.metadata.read','file.download']}]} employee="fixture-user"/>
    </MemoryRouter>;
    render(<>{view()}{view()}</>);
    await waitFor(()=>expect(screen.getAllByRole('heading',{name:'清仓配置预览'})).toHaveLength(2));
    for (const field of screen.getAllByLabelText('分类日期')) fireEvent.change(field,{target:{value:'2026-12-18'}});
    for (const field of screen.getAllByLabelText('价格原表')) fireEvent.change(field,{target:{files:[new File(['fixture'],'fixture.xlsx')]}});
    const buttons=screen.getAllByRole('button',{name:'生成配置预览'});
    fireEvent.click(buttons[0]);
    await waitFor(()=>expect(vi.mocked(coreRequest).mock.calls.filter(([path])=>path==='/files')).toHaveLength(1));
    fireEvent.click(buttons[1]);
    await screen.findByText(/另一个页面正在处理/);
    expect(vi.mocked(coreRequest).mock.calls.filter(([path])=>path==='/files')).toHaveLength(1);
  });

  it('浏览器不支持跨标签锁时不发起上传', async () => {
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), {locks:undefined}));
    vi.mocked(coreRequest).mockResolvedValue({brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
      <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','file.upload','file.metadata.read','file.download']}]} employee="fixture-user"/>
    </MemoryRouter>);
    await screen.findByRole('heading',{name:'清仓配置预览'});
    fireEvent.change(screen.getByLabelText('分类日期'),{target:{value:'2026-12-18'}});
    fireEvent.change(screen.getByLabelText('价格原表'),{target:{files:[new File(['fixture'],'fixture.xlsx')]}});
    fireEvent.click(screen.getByRole('button',{name:'生成配置预览'}));
    await screen.findByText(/无法保护跨标签操作/);
    expect(vi.mocked(coreRequest).mock.calls.some(([path])=>path==='/files')).toBe(false);
  });

  it('新页面恢复共享的未完成任务编号', async () => {
    const key='clearance-isolation:fixture-user:'+brand+':task';
    localStorage.setItem(key,'fixture-pending-task');
    vi.mocked(coreRequest).mockResolvedValue({brand_id:brand,module_id:'P3',application_id:applicationId,entry:'',reason:'NOT_RELEASED'});
    render(<MemoryRouter initialEntries={['/workspace/create?brand_id='+brand+'&module=P3&application_id='+applicationId]}>
      <TaskLaunch brand={brand} apps={[{...clearance,actions:['view','execute']}]} employee="fixture-user"/>
    </MemoryRouter>);
    await screen.findByText(/发现此前的隔离任务 fixture-pending-task/);
    expect((screen.getByRole('button',{name:'生成配置预览'}) as HTMLButtonElement).disabled).toBe(true);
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

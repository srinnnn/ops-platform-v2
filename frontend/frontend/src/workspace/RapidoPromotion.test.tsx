import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {Link,MemoryRouter,Route,Routes} from 'react-router-dom';
import {coreAll,coreRequest,type CoreEmployee} from '../api/core';
import EmployeeWorkspace from './EmployeeWorkspace';
import type {Promotion} from './rapidoPromotionApi';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreAll:vi.fn(),coreRequest:vi.fn()}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({logout:vi.fn()})}));
vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:()=> 'synthetic'}));
const brand='842552234f8c9496f6c55ba2359ae221';
const app={application_id:'p3-rapido-promotion',module_id:'P3',name:'常规促销',active:true,revision:1,actions:['view']};
const user:CoreEmployee={employee_id:'one',name:'合成员工',status:'ACTIVE',revision:1,is_superadmin:false};
const endpoint='/api/p3/v1/brands/'+brand+'/rapido-promotion-previews';
const request=vi.fn<typeof fetch>();
let granted=true;
let employee=user;
function page(){
  return <MemoryRouter initialEntries={['/workspace/workbench-p3?brand_id='+brand]}>
    <Link to="?brand_id=other">其他范围</Link><Link to={'?brand_id='+brand}>回到原范围</Link>
    <Routes><Route path="/workspace/:section" element={<EmployeeWorkspace user={employee}/>}/></Routes>
  </MemoryRouter>;
}
function respond(input:Promotion,change={}) {
  return Response.json({
    brand_id:brand,application_id:app.application_id,source:'SUPPLIED_SNAPSHOT',status:'PREVIEW_READY',
    writes_performed:0,issues:[],standard_sha256:'b'.repeat(64),preview_sha256:'c'.repeat(64),
    summary:{tier_count:input.tiers.length,code_count:input.codes.length},
    standard:{...input,brand_id:brand,shop_id:'sit-rapido-review',schema:'rapido-promotion-v1',state:'DRAFT',
      period:'DAILY',members:'ALL',enabled:true,time_limit:false,allow_coupon:true,allow_cash_coupon:false,
      allow_points:false,allow_red_packet:false,allow_balance:false,restore_market_price:false,...change},
  });
}
beforeEach(()=>{
  granted=true;
  employee=user;
  vi.stubGlobal('fetch',request);
  request.mockImplementation(async (_,opts)=>respond(JSON.parse(String(opts?.body))));
  vi.mocked(coreAll).mockImplementation(async path=>path==='/brands'?[brand,'other'].map(brand_id=>
    ({brand_id,name:brand_id===brand?'RAPIDO':'其他品牌',status:'ACTIVE',revision:1,access_epoch:1})):[app]);
  vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/me/permissions')?
    {employee_id:employee.employee_id,brand_id:new URL(path,'http://localhost').searchParams.get('brand_id'),
      authorization_revision:1,permissions:granted?[{module_id:'P3',application_id:app.application_id,action:'view'}]:[]}:
    {source:'core_executions',items:[],next_cursor:null});
});
afterEach(()=>{cleanup();vi.resetAllMocks();vi.restoreAllMocks();vi.unstubAllGlobals();});
const input=(name:string)=>document.querySelector<HTMLInputElement>('[name='+name+']')!;
const submit=()=>fireEvent.click(screen.getByRole('button',{name:'预览复查标准'}));
const findForm=()=>screen.findByRole('form',{name:'常规促销配置'});
function fill(){
  fireEvent.change(input('name'),{target:{value:'合成促销'}});
  fireEvent.input(input('start'),{target:{value:'2027-03-01T00:00'}});
  fireEvent.input(input('end'),{target:{value:'2027-03-10T23:59:59'}});
  fireEvent.change(input('tiers'),{target:{value:'300\t40\n600\t80\n'}});
  fireEvent.change(screen.getByLabelText(/参与商品/),{target:{value:'SELECTED'}});
  fireEvent.change(input('codes'),{target:{value:'0012, A2\nAB003\n'}});
}
function switchTabs(){
  const hidden=vi.spyOn(document,'hidden','get').mockReturnValue(true);
  fireEvent(document,new Event('visibilitychange'));
  expect(screen.queryByRole('form',{name:'常规促销配置'})).toBeNull();
  hidden.mockRestore();
  fireEvent(document,new Event('visibilitychange'));
}

it('从现有工作台按北京时间预览，切换方式和范围清除上次输入和草稿',async()=>{
  render(page());await findForm();fill();submit();
  await screen.findByText('已指定 3 个货号');
  expect(request.mock.calls[0][0]).toBe(endpoint);
  const options=request.mock.calls[0][1]!;
  expect(options).toMatchObject({credentials:'same-origin',headers:{'X-CSRF-Token':'synthetic'},method:'POST'});
  expect(JSON.parse(String(options.body))).toEqual({
    name:'合成促销',starts_at:'2027-03-01T00:00:00+08:00',ends_at:'2027-03-10T23:59:59+08:00',
    kind:'AMOUNT_OFF',tiers:[{threshold:'300',value:'40'},{threshold:'600',value:'80'}],
    scope:'SELECTED',codes:['0012','A2','AB003'],
  });
  fireEvent.change(screen.getByLabelText(/优惠方式/),{target:{value:'QUANTITY_DISCOUNT'}});
  expect(screen.queryByText(/仅供核对/)).toBeNull();
  expect(input('tiers').value).toBe('');
  fireEvent.change(input('tiers'),{target:{value:'2 8.5\n3 8'}});
  fireEvent.change(screen.getByLabelText(/参与商品/),{target:{value:'ALL'}});
  expect(input('codes')).toBeNull();
  submit();
  await screen.findByText('满 2 件打 8.5 折，满 3 件打 8 折');
  expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toMatchObject({codes:[],scope:'ALL',kind:'QUANTITY_DISCOUNT'});
  fireEvent.input(input('end'),{target:{value:'2027-03-11T00:00'}});
  expect(screen.queryByText(/仅供核对/)).toBeNull();
});

it('临时切换标签页重验后只恢复输入，撤权再授权不恢复',async()=>{
  render(page());await findForm();fill();submit();await screen.findByText(/仅供核对/);
  switchTabs();await findForm();
  expect(input('name').value).toBe('合成促销');
  expect(input('end').value).toContain('23:59:59');
  expect(input('codes').value).toContain('0012');
  expect(screen.queryByText(/仅供核对/)).toBeNull();
  granted=false;switchTabs();
  await screen.findByText(/当前品牌在此工作台没有可查看的应用/);
  granted=true;switchTabs();await findForm();
  expect(input('name').value).toBe('');
  expect(input('codes')).toBeNull();
});
it('其他品牌即使同应用也不能预览，换品牌、换人不带出临时输入',async()=>{
  const {rerender}=render(page());await findForm();fill();
  fireEvent.click(screen.getByText('其他范围'));
  await screen.findByText('仅可查看');
  expect(screen.queryByRole('form',{name:'常规促销配置'})).toBeNull();
  fireEvent.click(screen.getByText('回到原范围'));
  await findForm();expect(input('name').value).toBe('');
  fill();employee={...user,employee_id:'two'};rerender(page());
  await findForm();expect(input('name').value).toBe('');
  expect(request).not.toHaveBeenCalled();
});
it('多余空列、无权限及与本次活动不符的返回均不能生成草稿',async()=>{
  render(page());await findForm();fill();
  fireEvent.change(input('tiers'),{target:{value:'300\t40\t'}});
  submit();await screen.findByText(/第 1 档请填写/);
  expect(request).not.toHaveBeenCalled();
  fireEvent.change(input('tiers'),{target:{value:'300 40'}});
  request.mockResolvedValueOnce(Response.json({},{status:403}));
  submit();await screen.findByText(/当前账号无法预览/);
  request.mockImplementationOnce(async (_,opts)=>respond(JSON.parse(String(opts?.body)),{allow_coupon:false}));
  submit();await screen.findByText(/返回的标准与本次活动不符/);
  expect(screen.queryByText(/仅供核对/)).toBeNull();
});
it('修改输入后，迟到的旧请求不能覆盖本次预览',async()=>{
  let finish!:()=>void;
  request.mockImplementationOnce((_,opts)=>new Promise(resolve=>{
    finish=()=>resolve(respond(JSON.parse(String(opts?.body))));
  }));
  render(page());await findForm();fill();submit();
  await waitFor(()=>expect(request).toHaveBeenCalledOnce());
  fireEvent.change(input('name'),{target:{value:'修改后的活动'}});
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  submit();await screen.findByText('修改后的活动 · 复查标准草稿');
  await act(async()=>finish());
  expect(screen.queryByText('合成促销 · 复查标准草稿')).toBeNull();
  expect(screen.getByText('修改后的活动 · 复查标准草稿')).toBeTruthy();
});

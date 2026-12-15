// @vitest-environment jsdom
import React from 'react';
import {cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {afterEach,beforeEach,it,expect,vi} from 'vitest';
import App from './App.tsx';
if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
}
beforeEach(()=>vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockReturnValue(null));
afterEach(()=>{cleanup();sessionStorage.clear();vi.unstubAllGlobals();vi.unstubAllEnvs();window.history.replaceState({},'', '/');});
it('客户端下载有明确入口，不跳回首页且不把本机测试包当成SIT发行版',async()=>{
 const request=backend();window.history.replaceState({},'', '/downloads');render(<App/>);
 expect(await screen.findByRole('heading',{name:'员工机客户端',level:1})).toBeTruthy();
 expect(location.pathname).toBe('/downloads');
 expect(await screen.findByText('上海 SIT 安装包尚未发布，暂不能下载。')).toBeTruthy();
 expect(request).toHaveBeenCalledWith('/assets/employee-client/0.3.1/manifest.json',expect.objectContaining({credentials:'same-origin',cache:'no-store',redirect:'error',signal:expect.anything()}));
 expect(request.mock.calls.some(([url])=>url==='/assets/employee-client/0.2.0/manifest.json'||url==='/assets/employee-client/0.3.0/manifest.json')).toBe(false);
 expect(document.querySelectorAll('a[download]')).toHaveLength(0);
 fireEvent.click(screen.getByText('帮助',{selector:'summary span'}));
 expect(screen.getByRole('link',{name:'员工机客户端'}).getAttribute('href')).toBe('/downloads');
 expect(document.querySelector('.dw-brand-picker > label')).toBeNull();
 expect(screen.getByRole('combobox',{name:'品牌范围'})).toBeTruthy();
});
it('未登录电脑首次确认连接：公司登录后恢复原公开请求，仍需本人点击批准',async()=>{
 const challenge='AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
 const search='?'+new URLSearchParams({device_challenge:challenge,device_name:'首次连接电脑'});
 const anonymous=vi.fn(async()=>({ok:false,status:401,headers:new Headers(),json:async()=>({error:{code:'UNAUTHENTICATED',outcome:'NOT_APPLIED'}})}));
 vi.stubGlobal('fetch',anonymous);window.history.replaceState({},'', '/downloads'+search);render(<App/>);
 const login=await screen.findByRole('button',{name:'公司统一登录'});fireEvent.click(login);
 expect(sessionStorage.getItem('ops-device-login-request')).toBe(JSON.stringify({challenge,deviceName:'首次连接电脑'}));
 cleanup();backend();window.history.replaceState({},'', '/');render(<App/>);
 expect(await screen.findByRole('heading',{name:'连接这台员工机'})).toBeTruthy();
 expect(location.pathname+location.search).toBe('/downloads'+search);
 expect(screen.getByRole('button',{name:'确认连接此电脑'})).toBeTruthy();
 await waitFor(()=>expect(sessionStorage.getItem('ops-device-login-request')).toBeNull());
 expect(fetch.mock.calls.some(([,options])=>options?.method==='POST')).toBe(false);
});
function backend(admin=false){
 const fetch=vi.fn(async(url)=>{
 if(url==='/assets/employee-client/0.3.1/manifest.json'||url==='/assets/employee-client/0.2.0/manifest.json')return {ok:false,status:404,headers:new Headers(),json:async()=>({})};
 const body=url.endsWith('/me')?{employee_id:'synthetic-employee',name:'合成员工',status:'ACTIVE',revision:1,is_superadmin:admin}:
 url.includes('/me/permissions')?{employee_id:'synthetic-employee',brand_id:'alpha',permissions:[{module_id:'P1',application_id:'daily',action:'view'}],authorization_revision:2}:
 /\/applications(?:\?|$)/.test(url)?{items:[{application_id:'daily',name:'日报',module_id:'P1',actions:['view'],active:true,revision:1}],next_cursor:null}:
 new URL(url,window.location.origin).searchParams.get('q')==='其他品牌'?{items:[],next_cursor:null}:
 {items:[{brand_id:'alpha',name:'合成品牌',status:'ACTIVE',access_epoch:1,revision:1}],next_cursor:null};
 return new Response(JSON.stringify(body),{headers:{'Content-Type':'application/json'}});
 });vi.stubGlobal('fetch',fetch);return fetch;
}
it('历史应用深链回到基础工作站',async()=>{
 const request=backend();
 window.history.replaceState({},'', '/brands/alpha/applications/daily?task_id=task42');
 render(<App/>);
 await waitFor(()=>expect(location.pathname).toBe('/workspace'));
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
 fireEvent.click(screen.getByLabelText('管理入口'));
 fireEvent.click(screen.getByRole('link',{name:'品牌管理'}));
 expect(await screen.findByRole('heading',{name:'品牌管理',level:1})).toBeTruthy();
 expect(window.location.pathname).toBe('/admin/brands');
 expect(screen.getByRole('navigation',{name:'当前位置'}).textContent).toContain('品牌管理');
});

it.each([
 ['audit','security','安全与审计','审计记录'],['statistics','security','安全与审计','使用统计'],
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
  fireEvent.click(await screen.findByRole('link',{name:'安全与审计'}));
  await screen.findByRole('heading',{name:'安全与审计',level:1});
  fireEvent.click(screen.getByRole('link',{name:'员工管理'}));
  fireEvent.click(await screen.findByRole('link',{name:'员工授权'}));
  expect(location.pathname+location.search).toBe('/admin/cockpit/employees?tab=grants');
  expect(screen.getByRole('link',{name:'员工授权'}).getAttribute('aria-current')).toBe('page');
});

it('原资产占位页回到管理总览',async()=>{
 backend(true);window.history.replaceState({},'', '/admin/assets');render(<App/>);
 await screen.findByRole('heading',{name:'综合驾驶舱',level:1});
 expect(location.pathname).toBe('/admin/cockpit');
 fireEvent.click(screen.getByLabelText('管理入口'));
 expect(screen.getByRole('link',{name:'文件访问'}).getAttribute('href')).toBe('/admin/files');
 expect(screen.getByRole('link',{name:'系统监控'}).getAttribute('href')).toBe('/admin/cockpit/system');
});

it('系统监控读取连接池，区分待接入，并在权限撤销后清除旧数据',async()=>{
 let allowed=true;
 const request=vi.fn(async url=>{
  if(url.endsWith('/me'))return Response.json({employee_id:'admin',name:'合成管理员',status:'ACTIVE',is_superadmin:true,revision:1});
  if(url==='/customize_health')return new Response('ok\n',{headers:{'content-type':'text/plain'}});
  if(!allowed)return Response.json({error:{code:'FORBIDDEN'}},{status:403});
  const q=new URL(url,location.origin).searchParams;
  return Response.json({
   from:q.get('from'),to:q.get('to'),checked_at:'2026-12-04T08:00:00Z',
   instance:{source_version:null,database_engine:'postgres',functions_gate:'BLOCKED',review_dispatch_enabled:false,
    operation_receipts:true,operation_receipt_uploads:true},
   database_pool:{open:3,limit:10,in_use:1,idle:2,wait_count_total:0,wait_duration_ms_total:0,last_successful_probe_at:'2026-12-04T07:59:57Z'},
   api_metrics:{state:'NOT_CONNECTED',request_count:null,success_ratio:null,client_error_ratio:null,server_error_ratio:null,p50_ms:null,p95_ms:null,p99_ms:null},
   database_query_metrics:{state:'NOT_CONNECTED',error_ratio:null,p95_ms:null},
   infrastructure:{gateway:'NOT_CONNECTED',nas:'NOT_CONNECTED',logging:'NOT_CONNECTED',scheduler:'NOT_CONNECTED'},
   alerts:{state:'NOT_CONNECTED',items:[]},
  });
 });
 vi.stubGlobal('fetch',request);
 window.history.replaceState({},'', '/admin/cockpit/system?window=custom&from=2026-12-01&to=2026-12-04');
 render(<App/>);
 await screen.findByRole('heading',{name:'系统运行监控'});
 expect(await screen.findByRole('row',{name:/Functions.*执行入口已隔离/})).toBeTruthy();
 expect(await screen.findByRole('row',{name:/Portal.*探针可用/})).toBeTruthy();
 expect(screen.getByText('最近成功探测').nextElementSibling.textContent).toMatch(/15:59:57/);
 expect(screen.getAllByText('未接入').length).toBeGreaterThan(3);
 expect(screen.queryByText('128.6k')).toBeNull();
 expect(screen.queryByRole('combobox',{name:'品牌范围'})).toBeNull();
 expect(request.mock.calls.some(([url])=>url.includes('runtime-status?from=2026-12-01&to=2026-12-04'))).toBe(true);
 expect(request.mock.calls.some(([url])=>url.includes('/admin/brands'))).toBe(false);
 allowed=false;
 fireEvent(document,new Event('visibilitychange'));
 expect(screen.queryByRole('row',{name:/Functions.*执行入口已隔离/})).toBeNull();
 expect(await screen.findByText('当前账号无权查看运行状态。')).toBeTruthy();
 expect(screen.getByText('最近成功探测').nextElementSibling.textContent).toBe('—');
 expect(request.mock.calls.filter(([url])=>url.endsWith('/me')).length).toBeGreaterThan(1);
});

it('Portal 探针可用时，Core 失败保持数据库状态未知',async()=>{
 vi.stubGlobal('fetch',vi.fn(async url=>{
  if(url.endsWith('/me'))return Response.json({employee_id:'admin',name:'合成管理员',status:'ACTIVE',is_superadmin:true,revision:1});
  if(url==='/customize_health')return new Response('ok\n',{headers:{'content-type':'text/plain'}});
  return Response.json({error:{code:'DEPENDENCY_UNAVAILABLE'}},{status:503});
 }));
 window.history.replaceState({},'', '/admin/cockpit/system');
 render(<App/>);
 expect(await screen.findByRole('row',{name:/Portal.*探针可用/})).toBeTruthy();
 expect(await screen.findByText('暂时无法核实 Core 与数据库状态。')).toBeTruthy();
 expect(screen.getByRole('row',{name:/数据库.*未能核实/})).toBeTruthy();
});

it('Core 返回不完整的运行信息时不把数据库标为正常或回执标为关闭',async()=>{
 vi.stubGlobal('fetch',vi.fn(async url=>{
  if(url.endsWith('/me'))return Response.json({employee_id:'admin',name:'合成管理员',status:'ACTIVE',is_superadmin:true,revision:1});
  if(url==='/customize_health')return new Response('ok\n',{headers:{'content-type':'text/plain'}});
  const {searchParams}=new URL(url,location.origin);
  return Response.json({from:searchParams.get('from'),to:searchParams.get('to'),checked_at:'2026-12-04T08:00:00Z',
   instance:{},database_pool:{},infrastructure:{},api_metrics:{},database_query_metrics:{},alerts:{items:[]}});
 }));
 window.history.replaceState({},'', '/admin/cockpit/system');
 render(<App/>);
 expect(await screen.findByText('暂时无法核实 Core 与数据库状态。')).toBeTruthy();
 expect(screen.getByRole('row',{name:/数据库.*未能核实/})).toBeTruthy();
 expect(screen.getByRole('row',{name:/操作回执.*—/})).toBeTruthy();
 expect(screen.queryByText('上传回执已停用')).toBeNull();
});

it('效率分析区分未接入、无样本和已有人工工时',async()=>{
 vi.stubGlobal('fetch',vi.fn(async url=>{
  if(url.endsWith('/me'))return Response.json({employee_id:'admin',name:'合成管理员',status:'ACTIVE',is_superadmin:true,revision:1});
  if(url.includes('execution-timing')){
   const windowEnd=new URL(url,location.origin).searchParams.get('to');
   const first=windowEnd==='2026-12-01', measured=windowEnd==='2026-12-03';
   if(windowEnd==='2026-12-05' || windowEnd==='2026-12-06') return Response.json({
    source:'合成耗时',timing_state:'AVAILABLE',execution_count:1,execution_total_ms:8000,execution_avg_ms:8000,
    human_effort:{state:windowEnd==='2026-12-05'?'UNAVAILABLE':'AVAILABLE',sample_count:1,
     manual_baseline_ms:2000,human_intervention_ms:1000,saved_ms:500000,savings_ratio:250}});
   return Response.json({source:'core_trusted_task_workspace',timing_state:first?'NOT_CONNECTED':'NO_DATA',
    execution_count:0,execution_avg_ms:null,delivery_count:0,delivery_avg_ms:null,
    human_effort:{state:measured?'AVAILABLE':first?'NOT_CONNECTED':'NO_DATA',manual_baseline_ms:measured?3000:null,
     human_intervention_ms:measured?5000:null,saved_ms:measured?-2000:null,savings_ratio:measured?-2/3:null,sample_count:measured?1:null}});
  }
  return Response.json({items:[],next_cursor:null});
 }));
 window.history.replaceState({},'', '/admin/cockpit/efficiency?window=custom&from=2026-12-01&to=2026-12-01');
 render(<App/>);
 expect(await screen.findByText('所选范围未接入可信耗时数据。')).toBeTruthy();
 expect(screen.getByText('人工工时未接入。')).toBeTruthy();
 expect(screen.queryByText('0 条有效记录')).toBeNull();
 fireEvent.change(screen.getByLabelText('结束日期'),{target:{value:'2026-12-02'}});
 expect(await screen.findByText('所选时段无有效耗时样本。')).toBeTruthy();
 expect(screen.getByText('所选时段无人工工时样本。')).toBeTruthy();
 fireEvent.change(screen.getByLabelText('结束日期'),{target:{value:'2026-12-03'}});
 expect(await screen.findByText('增加 2 秒')).toBeTruthy();
 expect(screen.getByText('-66.67%')).toBeTruthy();
 fireEvent.change(screen.getByLabelText('结束日期'),{target:{value:'2026-12-04'}});
 expect(screen.queryByText('增加 2 秒')).toBeNull();
 expect(await screen.findByText('所选时段无人工工时样本。')).toBeTruthy();
 fireEvent.change(screen.getByLabelText('结束日期'),{target:{value:'2026-12-05'}});
 expect(await screen.findByText('人工工时来源暂不可用。')).toBeTruthy();
 expect(screen.getAllByText('8 秒').length).toBeGreaterThan(0);
 fireEvent.change(screen.getByLabelText('结束日期'),{target:{value:'2026-12-06'}});
 expect((await screen.findAllByText('8 秒')).length).toBeGreaterThan(0);
 await waitFor(()=>expect(screen.queryByText('人工工时来源暂不可用。')).toBeNull());
 expect(screen.getByText('暂未核实人工工时。')).toBeTruthy();
 expect(screen.queryByText('25,000%')).toBeNull();
});

it('效率分析按品牌、业务域和实际日期请求 Core，重置恢复原型的默认范围',async()=>{
 const requested=[];
 vi.stubGlobal('fetch',vi.fn(async url=>{
  if(url.endsWith('/me'))return Response.json({employee_id:'admin',name:'合成管理员',status:'ACTIVE',is_superadmin:true,revision:1});
  if(url.includes('execution-timing')){
   const filters=new URL(url,location.origin).searchParams;
   requested.push(filters);
   const found=filters.get('module_id')==='P4';
   return Response.json({source:'应用任务工作区耗时回执',timing_state:found?'AVAILABLE':'NOT_CONNECTED',
    execution_count:found?3:0,execution_avg_ms:found?4000:null,execution_total_ms:found?12001:null,delivery_count:0,delivery_avg_ms:null,
    human_effort:{state:'NOT_CONNECTED'}});
  }
  return Response.json({items:[{brand_id:'alpha',name:'合成品牌',status:'ACTIVE'}],next_cursor:null});
 }));
 window.history.replaceState({},'', '/admin/cockpit/efficiency');
 render(<App/>);
 const dates=await screen.findByRole('combobox',{name:'时间范围'});
 expect(dates.value).toBe('30d');
 await screen.findByText('所选范围未接入可信耗时数据。');
 expect(screen.getByRole('heading',{name:'提效总览'})).toBeTruthy();
 expect(screen.getByRole('table',{name:'业务操作耗时明细'}).textContent).toContain('暂无可核验');
 const days=filter=>(Date.parse(filter.get('to'))-Date.parse(filter.get('from')))/86400000+1;
 expect(days(requested.at(-1))).toBe(30);
 fireEvent.click(screen.getByRole('combobox',{name:'品牌范围'}));
 fireEvent.click(screen.getByRole('option',{name:'合成品牌'}));
 fireEvent.change(screen.getByRole('combobox',{name:'业务域'}),{target:{value:'P4'}});
 expect(await screen.findByText('4 秒')).toBeTruthy();
 const machineTotal=()=>within(screen.getByRole('heading',{name:'累计节省人工工时'}).closest('section')).getByText('自动化机器耗时',{selector:'dt'}).parentElement.querySelector('dd').textContent;
 expect(machineTotal()).toBe('12 秒');
 expect(screen.getByText('人工工时未接入。')).toBeTruthy();
 fireEvent.change(dates,{target:{value:'90d'}});
 await waitFor(()=>expect(days(requested.at(-1))).toBe(90));
 expect(requested.at(-1).get('brand_id')).toBe('alpha');
 expect(requested.at(-1).get('module_id')).toBe('P4');
 fireEvent.change(dates,{target:{value:'all'}});
 await waitFor(()=>expect(requested.at(-1).has('from')).toBe(false));
 expect(requested.at(-1).get('to')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
 const business=new URL(screen.getByRole('link',{name:'业务运行'}).getAttribute('href'),location.origin);
 expect(business.searchParams.get('brand_id')).toBe('alpha');
 expect(business.searchParams.has('module_id')).toBe(false);
 expect(business.searchParams.has('window')).toBe(false);
 fireEvent.click(screen.getByRole('button',{name:'重置筛选'}));
 await waitFor(()=>expect(days(requested.at(-1))).toBe(30));
 expect(requested.at(-1).has('module_id')).toBe(false);
 expect(requested.at(-1).has('brand_id')).toBe(false);
 expect(screen.getByRole('combobox',{name:'业务域'}).value).toBe('');
 expect(screen.getByRole('combobox',{name:'品牌范围'}).value).toBe('');
 await waitFor(()=>expect(machineTotal()).toBe('—'));
});

it('品牌运营按 Core 的真实品牌状态筛选，缺源时保留确认版指标',async()=>{
 vi.stubGlobal('fetch',vi.fn(async url=>{
  if(url.endsWith('/me'))return Response.json({employee_id:'admin',name:'合成管理员',status:'ACTIVE',is_superadmin:true,revision:1});
  if(url.includes('platform-task-summary')){
   const {searchParams}=new URL(url,location.origin);
   return Response.json({source:'core_executions',from:searchParams.get('from'),to:searchParams.get('to'),total:3,items:[
    {brand_id:'active',application_id:'active-app',state:'EXECUTION_COMPLETED',count:2},
    {brand_id:'inactive',application_id:'inactive-app',state:'OUTCOME_UNKNOWN',count:1},
   ]});
  }
  return Response.json({items:[
   {brand_id:'active',name:'有效品牌',status:'ACTIVE'},{brand_id:'inactive',name:'停用品牌',status:'INACTIVE'},
  ],next_cursor:null});
 }));
 window.history.replaceState({},'', '/admin/cockpit/brands');
 render(<App/>);
 const active=await screen.findByRole('row',{name:/有效品牌.*有效.*进入工作站/});
 expect(within(active).getByRole('cell',{name:'任务量未接入'}).textContent).toBe('—');
 fireEvent.change(screen.getByRole('combobox',{name:'品牌状态'}),{target:{value:'INACTIVE'}});
 const inactive=screen.getByRole('row',{name:/停用品牌.*停用.*进入工作站/});
 expect(within(inactive).getByRole('cell',{name:'任务量未接入'}).textContent).toBe('—');
 expect(screen.queryByRole('row',{name:/有效品牌/})).toBeNull();
 expect(screen.queryByText('查看派发明细与应用筛选')).toBeNull();
});

it('总览、品牌下钻与业务运行保持应用范围，无新派发时仍能核对历史终态',async()=>{
 const queries=[];
 vi.stubGlobal('fetch',vi.fn(async url=>{
  const {pathname,searchParams:q}=new URL(url,location.origin);
  if(pathname.endsWith('/me'))return Response.json({employee_id:'admin',name:'合成管理员',status:'ACTIVE',is_superadmin:true,revision:1});
  const from=q.get('from'),to=q.get('to'),application_id=q.get('application_id')||'';
  const scope={from,to,application_id,brand_id:q.get('brand_id')||'',module_id:q.get('module_id')||''};
  const data={state:'AVAILABLE',total:4,completed:1,failed:1,confirmed_terminal_count:2,unknown:1};
  const endpoint=pathname.split('/').at(-1);
  if(endpoint==='platform-task-summary'){
   const items=[{brand_id:'alpha',application_id:'other',state:'FAILED',module_id:'P1',count:8}];
   if(!scope.brand_id)items.push({brand_id:'beta',application_id:'daily',state:'QUEUED',module_id:'P1',count:1});
   return Response.json({source:'core_executions',from,to,total:scope.brand_id?8:9,items});
  }
  if(from)queries.push({endpoint,application_id});
  if(endpoint==='employee-activity')return Response.json({...scope,items:[{brand_id:scope.brand_id,state:'AVAILABLE',active_employee_count:0}]});
  if(endpoint==='brand-business-outcomes')return Response.json({...scope,items:[{brand_id:'alpha',...data}]});
  if(endpoint==='business-outcomes'){
   const totals={...data,pending:1};
   return Response.json({...scope,totals,domains:['P1','P2','P3','P4'].map(module_id=>({...totals,module_id}))});
  }
  if(endpoint==='business-outcome-trend')return Response.json({...scope,items:[{date:from,state:'AVAILABLE',completed:1,failed:1,unknown:1}]});
  if(endpoint==='business-exceptions')return Response.json({...scope,state:'AVAILABLE',total:0,items:[]});
  return Response.json({items:[{brand_id:'alpha',name:'合成品牌',status:'ACTIVE'}],next_cursor:null});
 }));
 window.history.replaceState({},'', '/admin/cockpit?window=custom&from=2026-12-03&to=2026-12-03');
 render(<App/>);
 fireEvent.click(await screen.findByText('查看派发明细与应用筛选'));
 const filter=await screen.findByRole('combobox',{name:'应用'});
 queries.length=0;
 fireEvent.change(filter,{target:{value:'daily'}});
 const brands=await screen.findByRole('link',{name:'进入品牌运营分析 →'});
 expect(brands.getAttribute('href')).toContain('application_id=daily');
 expect(screen.getByRole('link',{name:'查看业务运行 →'}).getAttribute('href')).toContain('application_id=daily');
 expect(screen.getByRole('link',{name:'系统监控'}).getAttribute('href')).not.toContain('application_id');
 fireEvent.click(brands);
 const row=await screen.findByRole('row',{name:/合成品牌.*50%/});
 expect(within(row).getAllByRole('cell').slice(1,6).map(cell=>cell.textContent)).toEqual(['4','50%','1','1','0']);
 fireEvent.click(within(row).getByRole('button',{name:/下钻/}));
 const drawer=within(await screen.findByRole('dialog'));
 expect(drawer.queryByText('other')).toBeNull();
 const target=drawer.getByRole('link',{name:/查看业务运行/});
 expect(target.getAttribute('href')).toContain('application_id=daily');
 fireEvent.click(target);
 await waitFor(()=>expect(location.pathname).toBe('/admin/cockpit/business'));
 expect(await within(screen.getByRole('group',{name:'任务总量'})).findByText('4')).toBeTruthy();
 for(const endpoint of ['employee-activity','brand-business-outcomes','business-outcomes','business-outcome-trend','business-exceptions']){
  const matching=queries.filter(item=>item.endpoint===endpoint);
  expect(matching.length).toBeGreaterThan(0);
  expect(matching.every(item=>item.application_id==='daily')).toBe(true);
 }
 fireEvent.click(screen.getByRole('button',{name:'清除应用筛选（daily）'}));
 await waitFor(()=>expect(queries.some(item=>item.endpoint==='business-outcomes'&&!item.application_id)).toBe(true));
 expect(location.search).not.toContain('application_id');
 expect(location.search).toContain('brand_id=alpha');
});

it('业务运行的已确认指标和页签独立于派发快照',async()=>{
 const requests=vi.fn(async url=>{
  if(url.endsWith('/me'))return Response.json({employee_id:'admin',name:'合成管理员',status:'ACTIVE',is_superadmin:true,revision:1});
  if(url.includes('platform-task-summary')){
   const {searchParams}=new URL(url,location.origin);
   return Response.json({source:'core_executions',from:searchParams.get('from'),to:searchParams.get('to'),total:5,items:[
    {brand_id:'alpha',application_id:'same-app',module_id:'P1',state:'QUEUED',count:2},
    {brand_id:'alpha',application_id:'same-app',module_id:'P4',state:'QUEUED',count:1},
    {brand_id:'alpha',application_id:'legacy-app',state:'FAILED',count:1},
    {brand_id:'alpha',application_id:'unmapped-app',module_id:'P5',state:'FAILED',count:1},
   ]});
  }
  return Response.json({items:[{brand_id:'alpha',name:'合成品牌',status:'ACTIVE'}],next_cursor:null});
 });
 vi.stubGlobal('fetch',requests);
 window.history.replaceState({},'', '/admin/cockpit/business');
 render(<App/>);
 const metric=()=>within(screen.getByRole('group',{name:'任务总量'}));
 await waitFor(()=>expect(requests.mock.calls.filter(([url])=>url.includes('platform-task-summary'))).toHaveLength(1));
 expect(metric().getByText('—')).toBeTruthy();
 fireEvent.click(screen.getByRole('button',{name:'P1 数据'}));
 expect(screen.getByRole('heading',{name:'P1 数据任务状态'})).toBeTruthy();
 expect(metric().getByText('—')).toBeTruthy();
 expect(screen.queryByText('查看派发明细与应用筛选')).toBeNull();
 expect(requests.mock.calls.filter(([url])=>url.includes('platform-task-summary'))).toHaveLength(1);
});

it('ignores arbitrary prototype return URLs',async()=>{
 backend();window.history.replaceState({},'', '/?return_brand=alpha&return_app=https://example.invalid');render(<App/>);
 await screen.findByRole('heading',{name:'今天，把重要的工作交给系统。'});
 expect(window.location.pathname).toBe('/workspace');
});

it.each([false,true])('refreshes the authenticated identity after self-demotion with receipts %s', async receipts => {
 vi.stubEnv('VITE_CORE_OPERATION_RECEIPTS', String(receipts));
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
 const id = new Headers(fetch.mock.calls[putIndex][1].headers).get('Operation-Id');
 const allowed = new Set(['/api/core/v1/me']);
 if (receipts) {
   expect(id).toMatch(/^[a-f0-9-]{36}$/);
   allowed.add('/api/core/v1/operations');
   allowed.add('/api/core/v1/operations/'+id);
 } else expect(id).toBeNull();
 const reads = fetch.mock.calls.slice(putIndex + 1);
 expect(reads.some(([url]) => url === '/api/core/v1/me')).toBe(true);
 expect(reads.every(([url,options]) => options.method === 'GET' && allowed.has(url))).toBe(true);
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

const afHandoffBrand='e4df136a99874a164cf5910e8f8921c9';
const hcoHandoffBrand='ac21743329a6a4f80f7be4438c19c5ef';
function reviewHandoffBackend(){
 const original=backend();
 const handler=original.getMockImplementation();
 original.mockImplementation(async(url,...args)=>{
   if(url===`/api/core/v1/brands/${afHandoffBrand}`||url===`/api/core/v1/brands/${hcoHandoffBrand}`)
     return Response.json({brand_id:url.split('/').at(-1),name:'合成复查品牌',status:'ACTIVE'});
   return handler(url,...args);
 });return original;
}
it.each([afHandoffBrand,hcoHandoffBrand])('真实客户端的已发布品牌确认页可达，进入页面不自动授权：%s',async brand=>{
 const request=reviewHandoffBackend();
 const hash='#'+new URLSearchParams({brand_id:brand,application_id:'p4-anf-hco-review',task_id:'original-task',code_challenge:'A'.repeat(43)});
 window.history.replaceState({},'', '/p4/connect'+hash);render(<App/>);
 expect(await screen.findByRole('button',{name:'允许本机执行'})).toBeTruthy();
 expect(location.pathname+location.hash).toBe('/p4/connect'+hash);
 expect(request.mock.calls.some(([url,options])=>url.includes('/my-review-session-grants')||options?.method==='POST')).toBe(false);
 expect(screen.getByText('合成复查品牌 · 活动复查 · 任务 original-task')).toBeTruthy();
});
it('客户端确认链接经本人登录返回后保留同一公开请求，不自动授权',async()=>{
 const hash='#'+new URLSearchParams({brand_id:afHandoffBrand,application_id:'p4-anf-hco-review',task_id:'original-task',code_challenge:'A'.repeat(43)});
 vi.stubGlobal('fetch',vi.fn(async()=>Response.json({error:{code:'UNAUTHENTICATED',outcome:'NOT_APPLIED'}},{status:401})));
 window.history.replaceState({},'', '/p4/connect'+hash);render(<App/>);
 fireEvent.click(await screen.findByRole('button',{name:'公司统一登录'}));
 expect(JSON.parse(sessionStorage.getItem('p4-pending-handoff-login')).fragment).toBe(hash.slice(1));
 cleanup();const request=reviewHandoffBackend();window.history.replaceState({},'', '/');render(<App/>);
 await screen.findByRole('button',{name:'允许本机执行'});
 expect(location.pathname+location.hash).toBe('/p4/connect'+hash);
 await waitFor(()=>expect(sessionStorage.getItem('p4-pending-handoff-login')).toBeNull());
 expect(request.mock.calls.some(([url,options])=>url.includes('/my-review-session-grants')||options?.method==='POST')).toBe(false);
});
it.each([
 ['b3fcfcc319ba669fae2a92780cc62601','p4-bape-price-verification'],
 ['842552234f8c9496f6c55ba2359ae221','p4-rapido-review'],
 ['44fb5b8cf9f4700a8ca57bd06605377e','p4-columbia-review'],
])('新三品牌精确组合可达原确认页且不自动授权：%s',async(brand_id,application_id)=>{
 const request=reviewHandoffBackend(),original=request.getMockImplementation();
 request.mockImplementation(async(url,...args)=>url===`/api/core/v1/brands/${brand_id}`?Response.json({brand_id,name:'合成新品牌',status:'ACTIVE'}):original(url,...args));
 const hash='#'+new URLSearchParams({brand_id,application_id,task_id:'original-task',code_challenge:'A'.repeat(43)});
 window.history.replaceState({},'', '/p4/connect'+hash);render(<App/>);
 await screen.findByRole('button',{name:'允许本机执行'});
 expect(location.pathname+location.hash).toBe('/p4/connect'+hash);
 expect(request.mock.calls.some(([url,options])=>url.includes('/my-review-session-grants')||options?.method==='POST')).toBe(false);
});
it('未发布品牌及其他应用仍不能使用本轮客户端确认入口',async()=>{
 const request=backend();
 window.history.replaceState({},'', '/p4/connect#'+new URLSearchParams({brand_id:afHandoffBrand,application_id:'p4-bape-price-verification',task_id:'task',code_challenge:'A'.repeat(43)}));
 render(<App/>);await waitFor(()=>expect(location.pathname).toBe('/workspace'));
 expect(screen.queryByRole('button',{name:'允许本机执行'})).toBeNull();
 expect(request.mock.calls.some(([url])=>url.includes('/my-review-session-grants'))).toBe(false);
});

it.each([
  ['P1 数据工作台', '数据工作台', 'workbench-p1'],
  ['P2 素材工作台', '素材工作台', 'workbench-p2'],
  ['P3 配置工作台', '配置工作台', 'workbench-p3'],
  ['P4 复查工作台', '复查工作台', 'workbench-p4'],
])('工作台正文标题与确认版一致，导航保留模块编号（%s）', async (navigationLabel, title, section) => {
  backend();
  window.history.replaceState({}, '', '/workspace?brand_id=alpha');
  render(<App/>);
  const link = await screen.findByRole('link', {name:navigationLabel});
  fireEvent.click(link);
  await screen.findByRole('heading', {name:title, level:1});
  expect(window.location.pathname + window.location.search).toBe('/workspace/' + section + '?brand_id=alpha');
  expect(screen.getByRole('link', {name:navigationLabel}).getAttribute('aria-current')).toBe('page');
  expect(within(screen.getByRole('navigation', {name:'当前位置'})).getByText(navigationLabel)).toBeTruthy();
});

it.each([
  ['P1','创建数据任务'],
  ['P2','创建素材任务'],
  ['P3','创建配置任务'],
  ['P4','创建复查任务'],
])('从 %s 工作台页头创建任务时预选作用域', async (module, label) => {
  const fetch = backend();
  const path = '/workspace/workbench-' + module.toLowerCase() + '?brand_id=alpha';
  window.history.replaceState({}, '', path);
  render(<App/>);
  await screen.findByText('合成品牌', {selector:'.dw-subtitle strong'});
  fireEvent.click(screen.getByRole('link', {name:label}));
  const dialog = within(await screen.findByRole('dialog', {name:'创建任务'}));
  expect(dialog.getByRole('combobox', {name:'业务工作台'}).value).toBe(module);
  expect(dialog.getByRole('combobox', {name:'品牌'}).value).toBe('alpha');
  expect(dialog.getByRole('button', {name:'创建任务'}).disabled).toBe(true);
  expect(fetch.mock.calls.some(([url])=>/\/api\/p[1-4]\//.test(url))).toBe(false);
  fireEvent.click(dialog.getByRole('button', {name:'取消'}));
  await waitFor(()=>expect(window.location.pathname + window.location.search).toBe(path));
  await waitFor(()=>expect(screen.queryByRole('dialog', {name:'创建任务'})).toBeNull());
});

it.each([
  [false, '/workspace', '今天，把重要的工作交给系统。', ['工作总览','P1 数据工作台','P2 素材工作台','P3 配置工作台','P4 复查工作台','我的工作流','执行计划','执行记录','使用反馈']],
  [true, '/admin/cockpit', '综合驾驶舱', ['综合驾驶舱','效率分析','品牌运营','业务运行','系统监控','安全与审计','员工管理','问题处理']],
])('按岗位进入数字工作站且只显示一套导航（超管=%s）', async (admin, path, title, links) => {
  backend(admin);
  render(<App/>);
  await screen.findByRole('heading',{name:title,level:1});
  expect(location.pathname).toBe(path);
  expect(Array.from(document.querySelectorAll('.dw-nav a'),link=>link.getAttribute('aria-label'))).toEqual(links);
  if(admin){
    expect(screen.getByRole('link',{name:'返回员工工作站'}).getAttribute('href')).toBe('/workspace');
    const shortcuts=screen.getByLabelText('管理入口').closest('details');
    expect(Array.from(shortcuts.querySelectorAll('a'),link=>link.getAttribute('href'))).toEqual(expect.arrayContaining([
      '/admin/cockpit/dictionary','/admin/brands','/admin/applications','/admin/files','/admin/automation','/admin/warehouse',
    ]));
  }
  expect(document.querySelector('.space-shell')).toBeNull();
  const picker = screen.getByRole('combobox',{name:'品牌范围'});
  fireEvent.click(picker);
  fireEvent.click(await screen.findByRole('option',{name:'合成品牌'}));
  const link = screen.getByRole('link',{name:admin?'品牌运营':'执行记录'});
  fireEvent.click(link);
  await screen.findByRole('heading',{name:admin?'品牌运营分析':'执行记录',level:1});
  expect(new URLSearchParams(location.search).get('brand_id')).toBe('alpha');
  expect(screen.getByRole('link',{name:admin?'品牌运营':'执行记录'}).getAttribute('aria-current')).toBe('page');
});

it.each(['', '/business', '/brands', '/security?tab=statistics'])('基础驾驶舱入口 %s 不请求历史业务统计', async section => {
  const request = backend(true);
  window.history.replaceState({}, '', '/admin/cockpit' + section + (section.includes('?') ? '&' : '?') + 'window=today');
  render(<App/>);
  await screen.findByRole('navigation', {name:'全平台管理'});
  if(!section.includes('security')) await waitFor(()=>expect(request.mock.calls.some(([url])=>url.includes('/admin/brands'))).toBe(true));
  expect(request.mock.calls.some(([url]) => url.endsWith('/statistics/task-summary'))).toBe(false);
});

it('工作总览核对品牌权限及切换范围时只有一个我的任务区', async () => {
  const errors = vi.spyOn(console, 'error');
  try {
    backend();
    window.history.replaceState({}, '', '/workspace');
    render(<App/>);
    expect(await screen.findByRole('heading', {name:'常用工作流'})).toBeTruthy();
    expect(screen.getAllByRole('heading', {name:'我的任务', level:2})).toHaveLength(1);

    const picker = screen.getByRole('combobox', {name:'品牌范围'});
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole('option', {name:'合成品牌'}));
    await waitFor(() => expect(new URLSearchParams(window.location.search).get('brand_id')).toBe('alpha'));
    expect(await screen.findByRole('heading', {name:'常用工作流'})).toBeTruthy();
    expect(screen.getAllByRole('heading', {name:'我的任务', level:2})).toHaveLength(1);
    expect(errors.mock.calls.filter(([message]) => message.includes('two children with the same key'))).toHaveLength(0);
  } finally {
    errors.mockRestore();
  }
});

it('普通员工直达驾驶舱子页时无管理数据读取',async()=>{
  const request=backend();
  window.history.replaceState({},'', '/admin/cockpit/security');
  render(<App/>);
  await screen.findByRole('alert');
  expect(document.querySelector('.digital-admin')).toBeNull();
  expect(request.mock.calls.some(([url])=>url.includes('/admin/') || url.includes('/statistics/'))).toBe(false);
});

it.each(['/workspace/p1','/workspace/p2','/workspace/p3','/workspace/p4','/workspace/plans','/workspace/dictionary'])('历史入口 %s 回到基础工作站，也不请求 Functions',async entry=>{
 const request=backend();
 window.history.replaceState({},'',entry+'?brand_id=alpha&task_id=old-run');
 render(<App/>);
 await screen.findByRole('heading',{name:'今天，把重要的工作交给系统。'});
 await waitFor(()=>expect(request.mock.calls.some(([url])=>url.includes('/me/permissions'))).toBe(true));
 expect(document.querySelector('iframe')).toBeNull();
 expect(screen.queryByRole('link',{name:/安装工具|品牌工作台|品牌工具集/})).toBeNull();
 expect(request.mock.calls.some(([url])=>/\/api\/(p[1-4]|functions)\//.test(url))).toBe(false);
});

it('单次耗时按同一尺度对比，交付耗时与缺失数据不进入横条',async()=>{
  const summary={source:'合成任务耗时',timing_state:'AVAILABLE',execution_count:2,execution_avg_ms:20000,
    execution_total_ms:40000,delivery_count:2,delivery_avg_ms:120000,
    human_effort:{state:'AVAILABLE',sample_count:2,manual_baseline_ms:20000,human_intervention_ms:0,saved_ms:20000,savings_ratio:1}};
  vi.stubGlobal('fetch',vi.fn(async url=>{
    if(url.endsWith('/me'))return Response.json({employee_id:'admin',name:'合成管理员',status:'ACTIVE',is_superadmin:true,revision:1});
    if(url.includes('execution-timing')){
      if(new URL(url,location.origin).searchParams.has('module_id')){
        return Response.json({...summary,timing_state:'NO_DATA',execution_count:0,execution_avg_ms:null,delivery_count:0,
          delivery_avg_ms:null,human_effort:{state:'NO_DATA',sample_count:0}});
      }
      return Response.json(summary);
    }
    return Response.json({items:[],next_cursor:null});
  }));
  window.history.replaceState({},'', '/admin/cockpit/efficiency');
  render(<App/>);
  const average=await screen.findByRole('region',{name:'单次任务耗时对比'});
  await within(average).findByText('2 分 0 秒');
  const bars=()=>[...screen.getByRole('region',{name:'单次任务耗时对比'}).querySelectorAll('.efficiency-duration-track span')];
  expect(bars().map(bar=>bar.style.width)).toEqual(['50%','100%','0%']);
  expect(within(average).getByText('0 秒')).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox',{name:'业务域'}),{target:{value:'P4'}});
  await screen.findByText('所选时段无有效耗时样本。');
  expect(bars()).toHaveLength(0);
});

it('管理中心自定义日期紧邻时间范围，并在切回固定时段时清除', async ()=>{
  backend(true);
  window.history.replaceState({},'', '/admin/cockpit?window=custom&from=2026-12-01&to=2026-12-03');
  render(<App/>);
  const range=await screen.findByRole('combobox',{name:'时间范围'});
  const dates=screen.getByRole('group',{name:'自定义日期'});
  expect(dates.previousElementSibling).toBe(range);
  expect(within(dates).getByLabelText('开始日期').value).toBe('2026-12-01');
  expect(within(dates).getByLabelText('结束日期').value).toBe('2026-12-03');
  fireEvent.change(range,{target:{value:'7d'}});
  await waitFor(()=>expect(screen.queryByRole('group',{name:'自定义日期'})).toBeNull());
  const query=new URLSearchParams(window.location.search);
  expect(query.has('from')).toBe(false);
  expect(query.has('to')).toBe(false);
});

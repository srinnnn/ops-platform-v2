import React from 'react';
import {afterEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {ApiError,coreRequest} from '../api/core';
import {CockpitRefreshContext} from './CockpitRefreshContext';
import DashboardOverview from './DashboardOverview';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
import {sourceFields,fixtureCoverage} from './managementProjection.fixture';
const from='2026-12-09',to='2026-12-10';
const missing={coverage:fixtureCoverage('NOT_CONNECTED'),state:'NOT_CONNECTED',total:null,completed:null,pending:null,failed:null,unknown:null,confirmed_terminal_count:null};
const props={ready:true,brand:'',brands:[{brand_id:'a',name:'合成品牌',status:'ACTIVE',access_epoch:1,revision:1}],
  range:'custom',start:from,end:to,systemsLink:'/system',businessLink:'/business',brandsLink:'/brands'};
const show=(epoch:number,brand='')=><MemoryRouter><CockpitRefreshContext.Provider value={epoch}><DashboardOverview {...props} brand={brand}/></CockpitRefreshContext.Provider></MemoryRouter>;
const metric=()=>within(screen.getByRole('region',{name:'业务经营'})).getByRole('group',{name:'业务任务总量'});
function reply(path:string,total:number) {
  const url=new URL(path,'https://synthetic.invalid'),q=url.searchParams,brand_id=q.get('brand_id')??'',application_id=q.get('application_id')??'';
  const scope={from,to,brand_id,application_id};
  if(path.startsWith('/admin/business-outcomes?'))return {...scope,...sourceFields(),totals:{coverage:fixtureCoverage('PARTIAL',brand_id),state:'PARTIAL',total,completed:total,pending:0,failed:0,unknown:0,confirmed_terminal_count:total},domains:['P1','P2','P3','P4'].map(module_id=>({...missing,module_id}))};
  if(path.startsWith('/admin/platform-task-summary?'))return {from,to,source:'core_executions',total,items:[{brand_id:'a',module_id:'P4',application_id:'review',state:'EXECUTION_COMPLETED',count:total}]};
  if(path.startsWith('/admin/runtime-status?'))return {from,to,checked_at:'2026-12-10T01:00:00Z',database_pool:{},api_metrics:{state:'NOT_CONNECTED',request_count:null,server_error_ratio:null,p95_ms:null}};
  if(path.startsWith('/admin/business-outcome-trend?'))return {...scope,...sourceFields('business_completed'),coverage:fixtureCoverage('NOT_CONNECTED','','','business_completed'),module_id:'',items:[from,to].map(date=>({date,state:'NOT_CONNECTED',completed:null,failed:null,unknown:null}))};
  if(path.startsWith('/admin/business-exceptions?'))return {...scope,...sourceFields(),coverage:fixtureCoverage('NOT_CONNECTED'),module_id:'',state:'NOT_CONNECTED',total:null,items:[],attention_counts:{unknown_results:null,p2_delayed_batches:null,event_coverage_gaps:null}};
  if(path.startsWith('/admin/brand-business-outcomes?'))return {...sourceFields(),from,to,application_id,items:q.getAll('brand_id').map(id=>({...missing,brand_id:id}))};
  if(path.startsWith('/admin/employee-activity?'))return {from,to,application_id,source:'CORE_BUSINESS_ACTIVITY',date_basis:'business_activity',items:(q.getAll('brand_id').length?q.getAll('brand_id'):['']).map(id=>({brand_id:id,state:'NOT_CONNECTED',source:'CORE_BUSINESS_ACTIVITY',coverage:{state:'NOT_CONNECTED',missing_scope:true,date_basis:'business_activity',covered_scopes:[]},active_employee_count:null}))};
  throw Error('unexpected synthetic request '+url.pathname);
}
afterEach(()=>{cleanup();vi.resetAllMocks();vi.unstubAllGlobals();});
function health(){vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('ok',{headers:{'content-type':'text/plain'}})));}
it('同范围成功核权后重读全部驾驶舱来源，未接入仍为缺证而非假零',async()=>{
  health();let total=1;
  vi.mocked(coreRequest).mockImplementation(async path=>reply(path,total) as never);
  const view=render(show(0));
  await waitFor(()=>expect(within(metric()).getByText('1')).toBeTruthy());
  fireEvent.change(screen.getByRole('combobox',{name:'应用'}),{target:{value:'review'}});
  await waitFor(()=>expect(vi.mocked(coreRequest).mock.calls.some(([path])=>path.startsWith('/admin/business-outcomes?')&&path.includes('application_id=review'))).toBe(true));
  const before=vi.mocked(coreRequest).mock.calls.map(([path])=>new URL(path,'https://synthetic.invalid').pathname);
  total=2;view.rerender(show(1));
  await waitFor(()=>expect(within(metric()).getByText('2')).toBeTruthy());
  expect((screen.getByRole('combobox',{name:'应用'}) as HTMLSelectElement).value).toBe('review');
  for(const path of new Set(before))await waitFor(()=>expect(vi.mocked(coreRequest).mock.calls.filter(([p])=>p.startsWith(path+'?')).length).toBeGreaterThan(before.filter(p=>p===path).length));
  expect(screen.getByText('未接入可按完成时间统计的业务终态数据。')).toBeTruthy();
  expect(screen.getAllByText('监控来源未接入',{selector:'small'})).toHaveLength(3);
  vi.mocked(coreRequest).mockRejectedValue(new ApiError(403,'PERMISSION_DENIED'));
  view.rerender(show(2));
  await waitFor(()=>expect(within(metric()).getByText('—')).toBeTruthy());
  expect(screen.queryByText('2',{selector:'.overview-metrics strong'})).toBeNull();
  vi.mocked(coreRequest).mockImplementation(async path=>reply(path,3) as never);
  view.rerender(show(3));
  await waitFor(()=>expect(within(metric()).getByText('3')).toBeTruthy());
  await waitFor(()=>expect(screen.queryByText('无权查看业务异常')).toBeNull());
});
it('新范围刷新会取消旧响应，迟到的旧统计不能覆盖新范围',async()=>{
  health();let finish!:(value:never)=>void;let oldSignal:AbortSignal|undefined;
  vi.mocked(coreRequest).mockImplementation((path,options)=>{
    if(path.startsWith('/admin/business-outcomes?')&&!new URL(path,'https://synthetic.invalid').searchParams.has('brand_id')){
      oldSignal=options?.signal;return new Promise(resolve=>{finish=resolve;});
    }
    return Promise.resolve(reply(path,3) as never);
  });
  const view=render(show(0));await waitFor(()=>expect(finish).toBeDefined());
  view.rerender(show(1,'a'));
  await waitFor(()=>expect(within(metric()).getByText('3')).toBeTruthy());
  expect(oldSignal?.aborted).toBe(true);
  await act(async()=>finish(reply('/admin/business-outcomes?from='+from+'&to='+to,99) as never));
  expect(within(metric()).getByText('3')).toBeTruthy();expect(screen.queryByText('99')).toBeNull();
});

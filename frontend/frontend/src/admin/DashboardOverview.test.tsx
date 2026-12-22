import React from 'react';
import {afterEach, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {ApiError, coreRequest} from '../api/core';
import DashboardOverview from './DashboardOverview';

vi.mock('../api/core', async original => ({...await original<typeof import('../api/core')>(), coreRequest: vi.fn()}));

import {sourceFields,fixtureCoverage} from './managementProjection.fixture';
const start = '2026-12-03';
const end = '2026-12-05';
const brand = (id: string, status = 'ACTIVE') => ({brand_id:id, name:`合成品牌 ${id}`, status, access_epoch:1, revision:1});
const props = {ready:true, brand:'', brands:['a','b','c','d','e','f'].map(id => brand(id,id === 'b' ? 'INACTIVE' : 'ACTIVE')),
  range:'custom', start, end, systemsLink:'/admin/cockpit/system?window=custom', businessLink:'/admin/cockpit/business?window=custom',
  brandsLink:'/admin/cockpit/brands?window=custom'};
const dispatch = (brand_id: string, state: string, count: number, application_id = 'daily') => ({brand_id, application_id, state, count});
const runtime = {from:start, to:end, checked_at:'2026-12-05T01:01:20Z', database_pool:{last_successful_probe_at:'2026-12-05T01:01:19Z'},
  api_metrics:{state:'NOT_CONNECTED', request_count:0, server_error_ratio:0, p95_ms:0}};
const region = (name: string) => within(screen.getByRole('region', {name}));
const metric = (section: string, name: string) => within(region(section).getByRole('group', {name}));

function show(next = props) {
  return <MemoryRouter><DashboardOverview {...next}/></MemoryRouter>;
}

afterEach(() => {cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals();});

it('一次读取派发，将已验证计数用于四个区块，保留真实零与未接入区别', async () => {
  const api = vi.mocked(coreRequest);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok',{headers:{'content-type':'text/plain'}})));
  api.mockImplementation(async path => path.startsWith('/admin/employee-activity?') ? {
    source:'CORE_BUSINESS_ACTIVITY',date_basis:'business_activity',from:start,to:end,application_id:'',
    items:(new URLSearchParams(path.split('?')[1]).getAll('brand_id').length?new URLSearchParams(path.split('?')[1]).getAll('brand_id'):['']).map(id=>({
      brand_id:id,source:id?'AUTHORITATIVE_VIEW':'CORE_BUSINESS_ACTIVITY',state:id?'AVAILABLE':'PARTIAL',active_employee_count:id?2:5,
      coverage:{state:id?'FULL':'PARTIAL',missing_scope:!id,date_basis:'business_activity',covered_scopes:id?[]:[{brand_id:'a',module_id:'P4',application_id:'review'}]},
    })),
  } : path.startsWith('/admin/business-outcome-trend?') ? {
    ...sourceFields('business_completed'),coverage:fixtureCoverage('NOT_CONNECTED','','','business_completed'),from:start,to:end,brand_id:'',application_id:'',module_id:'',items:[start,'2026-12-04',end].map(date=>({date,state:'NOT_CONNECTED',completed:null,failed:null,unknown:null})),
  } : path.startsWith('/admin/business-outcomes?') ? {
    ...sourceFields(),from:start,to:end,brand_id:'',
    domains:['P1','P2','P3','P4'].map(module_id=>({module_id,coverage:fixtureCoverage('NOT_CONNECTED'),state:'NOT_CONNECTED',completed:null,failed:null,pending:null,
      unknown:null,total:null,confirmed_terminal_count:null})),
    totals:{coverage:fixtureCoverage('PARTIAL'),state:'PARTIAL',completed:3,failed:1,pending:1,unknown:1,total:6,confirmed_terminal_count:4},
  } : path.startsWith('/admin/runtime-status?') ? runtime : {
    source:'core_executions', from:start, to:end, total:10,
    items:[dispatch('a','EXECUTION_COMPLETED',2), dispatch('a','OUTCOME_UNKNOWN',1), dispatch('a','FAILED',1),
      dispatch('b','QUEUED',4), dispatch('b','SCHEDULED',1), dispatch('b','CANCELLED',1,'other')],
  });
  render(show());
  expect(await metric('业务经营','业务任务总量').findByText('6')).toBeTruthy();
  expect(metric('业务经营','待执行').getByText('1')).toBeTruthy();
  expect(metric('业务经营','已完成').getByText('3')).toBeTruthy();
  expect(metric('业务经营','明确失败').getByText('1')).toBeTruthy();
  expect(metric('业务经营','UNKNOWN').getByText('1')).toBeTruthy();
  expect(await metric('业务经营','活跃员工').findByText('5')).toBeTruthy();
  expect(metric('业务经营','活跃员工').getByText(/部分覆盖.*业务活动日/)).toBeTruthy();
  expect(region('业务经营').getByText('75%')).toBeTruthy();
  expect(region('业务经营').getByText('部分覆盖，仅统计已接入业务')).toBeTruthy();
  expect(region('业务运行趋势').getByText('未接入可按完成时间统计的业务终态数据。')).toBeTruthy();
  expect(region('需要管理员关注').getByText('UNKNOWN 结果待核实')).toBeTruthy();
  expect(region('需要管理员关注').getByText('P2 素材延迟批次')).toBeTruthy();
  expect(await metric('平台健康','服务在线').findByText('Portal、Core 已响应')).toBeTruthy();
  expect(metric('平台健康','数据库连接').getByText('探测通过')).toBeTruthy();
  expect(metric('平台健康','API 请求量').getByText('—')).toBeTruthy();
  expect(metric('平台健康','API P95 延迟').getByText('监控来源未接入')).toBeTruthy();
  const table = within(screen.getByRole('table',{name:'品牌运行概览'}));
  expect(table.getAllByRole('row')).toHaveLength(6);
  expect(table.getByText('停用')).toBeTruthy();
  const brandRow=within(table.getByRole('row',{name:/合成品牌 c/}));
  expect(brandRow.getAllByText('—')).toHaveLength(4);
  expect(brandRow.getByText('2')).toBeTruthy();
  expect(screen.getByRole('link',{name:'查看系统监控 →'}).getAttribute('href')).toBe(props.systemsLink);
  expect(screen.getByRole('link',{name:'查看业务运行 →'}).getAttribute('href')).toBe(props.businessLink);
  expect(screen.getByRole('link',{name:'进入品牌运营分析 →'}).getAttribute('href')).toBe(props.brandsLink);
  expect(api.mock.calls.filter(([path]) => path.startsWith('/admin/platform-task-summary'))).toHaveLength(1);
  fireEvent.click(screen.getByText('查看派发明细与应用筛选'));
  fireEvent.change(screen.getByRole('combobox',{name:'应用'}),{target:{value:'other'}});
  await waitFor(()=>expect(api.mock.calls.some(([path])=>path.includes('business-outcomes?')&&path.includes('application_id=other'))).toBe(true));
  expect(region('业务经营').queryByText('75%')).toBeNull();
  expect(metric('业务经营','业务任务总量').getByText('—')).toBeTruthy();
  expect(metric('业务经营','UNKNOWN').getByText('—')).toBeTruthy();
  expect(api.mock.calls.filter(([path]) => path.startsWith('/admin/platform-task-summary'))).toHaveLength(1);
});

it('管理范围未确认时不读数据，确认后按指定品牌筛选并拒绝误入品牌', async () => {
  const api = vi.mocked(coreRequest);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok',{headers:{'content-type':'text/plain'}})));
  api.mockImplementation(async path => path.startsWith('/admin/runtime-status?') ? runtime : {
    source:'core_executions', from:start, to:end, total:2, items:[dispatch('foreign','EXECUTION_COMPLETED',2)],
  });
  const view = render(show({...props, brand:'a', ready:false, brands:[]}));
  expect(api).not.toHaveBeenCalled();
  expect(metric('业务经营','业务任务总量').getByText('—')).toBeTruthy();
  view.rerender(show({...props, brand:'a', brands:[brand('a')]}));
  expect((await region('业务经营').findByRole('alert')).textContent).toMatch(/暂不可用|暂时无法读取/);
  expect(metric('业务经营','已完成').getByText('—')).toBeTruthy();
  expect(screen.queryByRole('row',{name:/foreign/})).toBeNull();
  expect(api).toHaveBeenCalledWith(`/admin/platform-task-summary?from=${start}&to=${end}&brand_id=a`,{signal:expect.any(AbortSignal)});
});

it('权限拒绝和重新核对不沿用之前的派发或探测数据', async () => {
  const api = vi.mocked(coreRequest);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null,{status:503})));
  let denied = false;
  api.mockImplementation(async path => {
    if (denied) throw new ApiError(403,'PERMISSION_DENIED');
    return path.startsWith('/admin/runtime-status?') ? runtime : {source:'core_executions', from:start, to:end, total:0, items:[]};
  });
  const view = render(show());
  expect(await metric('业务经营','业务任务总量').findByText('—')).toBeTruthy();
  expect(await metric('平台健康','数据库连接').findByText('探测通过')).toBeTruthy();
  const previous = api.mock.calls[0][1]?.signal;
  view.rerender(show({...props, ready:false, brands:[]}));
  expect(metric('业务经营','业务任务总量').getByText('—')).toBeTruthy();
  expect(metric('平台健康','数据库连接').getByText('—')).toBeTruthy();
  expect(previous?.aborted).toBe(true);
  denied = true;
  view.rerender(show());
  expect((await region('业务经营').findByRole('alert')).textContent).toContain('无权查看');
  await waitFor(() => expect(region('平台健康').getByText('当前账号无权查看运行状态。')).toBeTruthy());
  expect(metric('平台健康','数据库连接').getByText('—')).toBeTruthy();
});

it('零请求不产生比率，事件采集延迟独立保留实测零',async()=>{
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('ok',{headers:{'content-type':'text/plain'}})));
  vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/admin/runtime-status?')?
    {...runtime,api_metrics:{...runtime.api_metrics,state:'NO_DATA'},event_ingest_lag_ms:0}:
    {source:'core_executions',from:start,to:end,total:0,items:[]});
  render(show());
  expect(await metric('平台健康','API 请求量').findByText('0')).toBeTruthy();
  expect(metric('平台健康','5xx 错误率').getByText('—')).toBeTruthy();
  expect(metric('平台健康','API P95 延迟').getByText('—')).toBeTruthy();
  expect(metric('平台健康','事件采集延迟').getByText('0 ms')).toBeTruthy();
});

it.each([['CORE_HTTP_OBSERVATIONS',true],['CORE_GORM_OBSERVATIONS',false]])('总览仅使用匹配的部分覆盖 HTTP 数据 %s',async(source,valid)=>{
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('ok',{headers:{'content-type':'text/plain'}})));
  vi.mocked(coreRequest).mockImplementation(async path=>path.startsWith('/admin/runtime-status?')?{...runtime,api_metrics:{
    state:'PARTIAL',request_count:18,success_ratio:1,client_error_ratio:0,server_error_ratio:0,p50_ms:2,p95_ms:8,p99_ms:null,
    observation:{scope:'CORE_API',source,coverage:'PARTIAL',percentile_method:'BUCKET_UPPER_BOUND',histogram_version:1,
      first_observed_at:'2026-12-05T00:15:00Z',last_observed_at:'2026-12-05T01:00:00Z'}}}:
    {source:'core_executions',from:start,to:end,total:0,items:[]});
  render(show());
  await metric('平台健康','数据库连接').findByText('探测通过');
  expect(metric('平台健康','API 请求量').getByText(valid?'18':'—')).toBeTruthy();
  expect(metric('平台健康','5xx 错误率').getByText(valid?'0%':'—')).toBeTruthy();
  expect(metric('平台健康','API P95 延迟').getByText(valid?'8 ms':'—')).toBeTruthy();
  expect(region('平台健康').queryAllByText(/部分覆盖.*延迟为桶上界估算/)).toHaveLength(valid?1:0);
});

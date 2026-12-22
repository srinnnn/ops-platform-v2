import React from 'react';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {coreRequest} from '../api/core';
import SystemMonitoring from './SystemMonitoring';

const {refreshIdentity} = vi.hoisted(()=>({refreshIdentity:vi.fn()}));
vi.mock('../api/core', async load=>({...await load<typeof import('../api/core')>(),coreRequest:vi.fn()}));
vi.mock('../auth/AuthProvider.jsx', ()=>({useAuth:()=>({refresh:refreshIdentity})}));

const from='2026-11-28';
const to='2026-12-04';
const snapshot={
  from,to,checked_at:'2026-12-04T09:20:00Z',
  instance:{source_version:null,database_engine:'postgres',functions_gate:'BLOCKED',
    review_dispatch_enabled:false,operation_receipts:true,operation_receipt_uploads:false},
  database_pool:{open:7,in_use:5,idle:2,limit:null,wait_count_total:4,wait_duration_ms_total:38,
    last_successful_probe_at:'2026-12-04T09:19:00Z'},
  api_metrics:{state:'AVAILABLE',request_count:123,success_ratio:0.92,client_error_ratio:0.04,server_error_ratio:0.04,
    p50_ms:12,p95_ms:31,p99_ms:53},
  database_query_metrics:{state:'AVAILABLE',error_ratio:0.02,p95_ms:41},
  infrastructure:{gateway:'NOT_CONNECTED',nas:'NOT_CONNECTED',logging:'NOT_CONNECTED',scheduler:'NOT_CONNECTED'},
  alerts:{state:'AVAILABLE',items:[{id:'fixture',occurred_at:'2026-12-04T09:15:00Z',service:'Core',category:'模拟异常',
    severity:'警告',request_id:'fixture-request',status:'待核查'}]},
};

function renderMonitoring(response:unknown) {
  vi.mocked(coreRequest).mockResolvedValue(response);
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('ok',{headers:{'Content-Type':'text/plain'}})));
  return render(<SystemMonitoring range="custom" start={from} end={to}/>);
}

afterEach(()=>{cleanup();vi.useRealTimers();vi.unstubAllGlobals();vi.clearAllMocks();});

it.each([
  ['NO_DATA',[], '所选时段无运行异常。'],
  ['UNAVAILABLE',[], '暂不可用'],
  ['AVAILABLE',[], '未能核实'],
  ['NO_DATA',snapshot.alerts.items, '未能核实'],
] as const)('核对告警空态 %s（用例 %#）',async(state,items,label)=>{
  renderMonitoring({...snapshot,alerts:{state,items:[...items]}});
  await screen.findByText('探针可用');
  expect(within(screen.getByRole('table',{name:'运行异常'})).getByText(label)).toBeTruthy();
});

it('自动刷新时保持同一异常详情并更新状态，异常消失后不再自动打开',async()=>{
  HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  HTMLDialogElement.prototype.close=function(){this.open=false;};
  vi.useFakeTimers({toFake:['setInterval','clearInterval']});
  await act(async()=>{renderMonitoring(snapshot);});
  fireEvent.click(screen.getByRole('button',{name:'查看'}));
  const dialog=screen.getByRole('dialog');
  vi.mocked(coreRequest).mockResolvedValueOnce({...snapshot,alerts:{state:'AVAILABLE',items:[
    {...snapshot.alerts.items[0],status:'已恢复'},
  ]}});
  const tick=()=>act(async()=>{await vi.advanceTimersByTimeAsync(60_000);});
  await tick();
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(within(dialog).getByText(/已恢复/)).toBeTruthy();
  vi.mocked(coreRequest).mockResolvedValueOnce({...snapshot,alerts:{state:'NO_DATA',items:[]}});
  await tick();
  expect(screen.queryByRole('dialog')).toBeNull();
  await tick();
  expect(screen.getByRole('button',{name:'查看'})).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'查看'}));
  vi.mocked(coreRequest).mockRejectedValueOnce(new Error('offline'));
  await tick();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('fixture-request')).toBeNull();
  expect(within(screen.getByRole('table',{name:'运行异常'})).getByText('未能核实')).toBeTruthy();
});

it('按 Demo 顺序展示指标、服务及异常，并保留实时数据和刷新', async()=>{
  renderMonitoring(snapshot);
  await screen.findByText('探针可用');
  expect(screen.getAllByRole('heading',{level:2}).map(heading=>heading.textContent)).toEqual([
    'API 运行指标','数据库运行指标','服务与基础设施状态','运行异常',
  ]);
  const api=screen.getByRole('region',{name:'API 运行指标'});
  expect(await within(api).findByText('31 ms / 53 ms')).toBeTruthy();
  const db=screen.getByRole('region',{name:'数据库运行指标'});
  expect(within(db).getByText('7 / —')).toBeTruthy();
  expect(within(db).getByText('38 ms')).toBeTruthy();
  expect(within(db).getByText('最近成功探测').nextElementSibling?.textContent).toContain('17:19:00');
  const services=screen.getByRole('region',{name:'服务与基础设施状态'});
  expect(within(services).getByText('执行入口已隔离')).toBeTruthy();
  expect(within(services).getByText('上传回执已停用')).toBeTruthy();
  expect(within(screen.getByRole('table',{name:'运行异常'})).getByText('fixture-request')).toBeTruthy();
  expect(coreRequest).toHaveBeenCalledWith(`/admin/runtime-status?from=${from}&to=${to}`,{signal:expect.any(AbortSignal)});
  fireEvent.click(within(services).getByRole('button',{name:'刷新监控'}));
  await waitFor(()=>expect(coreRequest).toHaveBeenCalledTimes(2));
});

it('未接入时保留指标和告警表布局，只呈现有来源的数据', async()=>{
  renderMonitoring({...snapshot,api_metrics:{...snapshot.api_metrics,state:'NOT_CONNECTED'},
    database_query_metrics:{...snapshot.database_query_metrics,state:'NOT_CONNECTED'},
    alerts:{...snapshot.alerts,state:'NOT_CONNECTED'}});
  const api=screen.getByRole('region',{name:'API 运行指标'});
  expect(await within(api).findByText('未接入')).toBeTruthy();
  expect(within(api).queryByText('123')).toBeNull();
  const db=screen.getByRole('region',{name:'数据库运行指标'});
  expect(within(db).getByText('查询统计 · 未接入')).toBeTruthy();
  expect(within(db).getByText('7 / —')).toBeTruthy();
  expect(within(db).queryByText('41 ms')).toBeNull();
  const alerts=screen.getByRole('table',{name:'运行异常'});
  expect(within(alerts).getByRole('columnheader',{name:'关联 ID'})).toBeTruthy();
  expect(within(alerts).getByText('未接入')).toBeTruthy();
  expect(within(alerts).queryByText('fixture-request')).toBeNull();
});

it('仅打开当前行的公开证据，关闭归还焦点，更改日期后清除明细',async()=>{
  HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  HTMLDialogElement.prototype.close=function(){this.open=false;};
  const view=renderMonitoring(snapshot);
  const trigger=await screen.findByRole('button',{name:'查看'});
  fireEvent.click(trigger);
  const modal=screen.getByRole('dialog',{name:'Core · 模拟异常'});
  expect(within(modal).getByText(/fixture-request/)).toBeTruthy();
  fireEvent.click(within(modal).getByRole('button',{name:'关闭异常详情'}));
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  view.rerender(<SystemMonitoring range="custom" start={to} end={from}/>);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('fixture-request')).toBeNull();
});

it('完整零请求保留计数，分母为空时不显示比率，设施来源与实测状态独立', async()=>{
  renderMonitoring({...snapshot,api_metrics:{...snapshot.api_metrics,state:'NO_DATA',request_count:0},
    infrastructure:{gateway:'HEALTHY',nas:'DEGRADED',logging:'DOWN',scheduler:'AVAILABLE'}});
  const api=screen.getByRole('region',{name:'API 运行指标'});
  expect(await within(api).findByText('所选时段无数据')).toBeTruthy();
  expect(within(api).getByText('请求总量').nextElementSibling?.textContent).toBe('0');
  expect(within(api).getByText('2xx 比例').nextElementSibling?.textContent).toBe('—');
  const rows=screen.getByRole('table',{name:'服务与基础设施状态'});
  for(const [name,state] of [['Nginx / ALB','正常'],['共享文件存储','性能下降'],['日志采集','不可用'],['后台调度','已接入']]){
    const row=within(rows).getByRole('rowheader',{name:new RegExp(name)}).closest('tr')!;
    expect(within(row).getByRole('cell').textContent).toBe(state);
  }
});

const observed={coverage:'PARTIAL',first_observed_at:'2026-12-04T01:00:00Z',last_observed_at:'2026-12-04T02:00:00Z',
  percentile_method:'BUCKET_UPPER_BOUND',histogram_version:1};
const httpObservation={...observed,source:'CORE_HTTP_OBSERVATIONS',scope:'CORE_API'};
const sqlObservation={...observed,source:'CORE_GORM_OBSERVATIONS',scope:'CORE_GORM'};

it('部分覆盖仅显示所记录的 Core 请求与数据库调用，分位溢出继续留空',async()=>{
  renderMonitoring({...snapshot,api_metrics:{...snapshot.api_metrics,state:'PARTIAL',observation:httpObservation,p99_ms:null},
    database_query_metrics:{state:'PARTIAL',observation:sqlObservation,error_ratio:0,p95_ms:0}});
  const api=within(screen.getByRole('region',{name:'API 运行指标'}));
  expect(await api.findByText(/部分覆盖.*延迟为桶上界估算.*Core API/)).toBeTruthy();
  expect(api.getByText('请求总量').nextElementSibling?.textContent).toBe('123');
  expect(api.getByText('P95 / P99 延迟').nextElementSibling?.textContent).toBe('31 ms / —');
  const db=within(screen.getByRole('region',{name:'数据库运行指标'}));
  expect(db.getByText(/部分覆盖.*仅 Core GORM 查询/)).toBeTruthy();
  expect(db.getByText('查询失败比例').nextElementSibling?.textContent).toBe('0%');
  expect(screen.getByRole('rowheader',{name:/Nginx \/ ALB/}).closest('tr')?.textContent).toContain('未接入');
});

it.each([sqlObservation,{...httpObservation,unexpected:true},{...httpObservation,histogram_version:2},{...httpObservation,first_observed_at:null},
  {...httpObservation,last_observed_at:'2026-12-04T16:00:00Z'}])('来源不符、时间损坏或越界只拒绝该组',async observation=>{
  renderMonitoring({...snapshot,api_metrics:{...snapshot.api_metrics,state:'PARTIAL',observation}});
  const api=within(screen.getByRole('region',{name:'API 运行指标'}));
  expect(await api.findByText('暂不可用')).toBeTruthy();
  expect(api.getByText('请求总量').nextElementSibling?.textContent).toBe('—');
  expect(screen.getByText('查询 P95').nextElementSibling?.textContent).toBe('41 ms');
});

it('没有已观测样本时不输出全窗零请求',async()=>{
  renderMonitoring({...snapshot,api_metrics:{state:'NOT_CONNECTED',request_count:null,success_ratio:null,client_error_ratio:null,
    server_error_ratio:null,p50_ms:null,p95_ms:null,p99_ms:null,observation:{...httpObservation,first_observed_at:null,last_observed_at:null}}});
  const api=within(screen.getByRole('region',{name:'API 运行指标'}));
  expect(await api.findByText('所选时段缺少已记录样本')).toBeTruthy();
  expect(api.getByText('请求总量').nextElementSibling?.textContent).toBe('—');
});

it.each([
  {success_ratio:1,client_error_ratio:1,server_error_ratio:1},
  {p50_ms:0,p95_ms:null,p99_ms:1},
])('互斥状态比例或延迟桶不一致时仅拒绝 HTTP 观测',async invalid=>{
  renderMonitoring({...snapshot,api_metrics:{...snapshot.api_metrics,state:'PARTIAL',observation:httpObservation,...invalid}});
  const api=within(screen.getByRole('region',{name:'API 运行指标'}));
  expect(await api.findByText('暂不可用')).toBeTruthy();
  expect(api.getByText('请求总量').nextElementSibling?.textContent).toBe('—');
  expect(screen.getByText('查询 P95').nextElementSibling?.textContent).toBe('41 ms');
  expect(screen.getByText('使用中连接').nextElementSibling?.textContent).toBe('5');
});

it('互斥比例总和允许双精度计算产生的末位偏差',async()=>{
  renderMonitoring({...snapshot,api_metrics:{...snapshot.api_metrics,state:'PARTIAL',observation:httpObservation,
    success_ratio:0.5,client_error_ratio:0.25,server_error_ratio:0.25+Number.EPSILON}});
  const api=within(screen.getByRole('region',{name:'API 运行指标'}));
  expect(await api.findByText(/延迟为桶上界估算/)).toBeTruthy();
  expect(api.getByText('请求总量').nextElementSibling?.textContent).toBe('123');
});

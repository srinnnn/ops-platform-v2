import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {webcrypto} from 'node:crypto';
import {afterEach, expect, it, vi} from 'vitest';
import {reviewApi, uncertain, type ReviewApi} from './api';
import {COLUMBIA_APPLICATION_ID, COLUMBIA_BRAND_ID, roles, roleNames} from './constants';
import {advance, canCancel, create, recover} from './recovery';
import {columbiaWorkbenchRegistration as registration} from './registration';
import {appendPage} from './collector';
import ColumbiaResultView from './ColumbiaResultView';
import ColumbiaLaunchPanel from './ColumbiaLaunchPanel';
import type {Mode, Task} from './types';

const employee = 'employee';
const task: Task = {
  task_id: 'task-1', employee_id: employee, brand_id: COLUMBIA_BRAND_ID, application_id: COLUMBIA_APPLICATION_ID,
  shop_id: 'sit-columbia-review', execution_contract: 'columbia-review-v2', operation: 'web', state: 'COLLECTING',
};
const signal = new AbortController().signal;
const done = {...task, state: 'COMPLETED', summary: {status: '存在差异', processed: 2}};
const file = {file_id: 'file-1', name: 'result.zip', size: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('仅注册指定品牌应用的两种 P4 入口', () => {
  const scope = {brandId: task.brand_id, moduleId: 'P4', applicationId: task.application_id, entry: 'PORTABLE_REVIEW'};
  expect(registration.matchEntry?.(scope)).toBe(true);
  expect(registration.matchEntry?.({...scope, entry: 'P4_COLLECTOR_REVIEW'})).toBe(true);
  expect(registration.matchEntry?.({...scope, entry: 'DRAFT'})).toBe(false);
  expect(registration.matchEntry?.({...scope, brandId: 'unrelated'})).toBe(false);
});

function launch() {
  vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: object, job: () => unknown) => job()}});
  render(<ColumbiaLaunchPanel employee={employee} isSuperadmin={false} brandId={task.brand_id}
    application={{application_id: task.application_id, module_id: 'P4', name: '复查', active: true, revision: 1,
      actions: ['view', 'execute', 'file.upload']}}
    entry="PORTABLE_REVIEW" taskName="核验" plannedTime={null} reminderTime={null} notify={false} templateId="" sensitive={false}/>);
}

it('按角色预览，改动排期年份会撤销确认', async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({items: []}))
    .mockResolvedValueOnce(Response.json({workbooks: {brand: ['排期']}, source_rows: [{sheet:'排期', row: 2, speech:'活动'}]}));
  vi.stubGlobal('fetch', request);
  launch();
  const mode = await screen.findByLabelText('复核类型');
  for (const key of Object.keys(roles) as Mode[]) {
    fireEvent.change(mode, {target: {value: key}});
    for (const role of roles[key]) expect(screen.getByLabelText(roleNames[role])).toBeTruthy();
    expect(document.querySelectorAll('input[type="file"]')).toHaveLength(roles[key].length);
  }
  fireEvent.change(screen.getByLabelText('品牌原表'), {target: {files: [new File(['x'], 'book.xlsx')]}});
  expect((screen.getByText('预览原表') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('排期年份'), {target: {value: '2026'}});
  fireEvent.click(screen.getByText('预览原表'));
  const confirm = await screen.findByText('确认并准备采集') as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  const body = request.mock.calls[1][1].body as FormData;
  expect(request.mock.calls[1][0]).toMatch(/\/preview$/);
  expect(JSON.parse(String(body.get('parameters')))).toEqual({year: 2026, confirmed: false});
  fireEvent.click(screen.getByRole('checkbox'));
  expect(confirm.disabled).toBe(false);
  fireEvent.change(screen.getByLabelText('排期年份'), {target: {value: '2027'}});
  expect(screen.queryByText('确认并准备采集')).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
});

it('自定义列预览的选择随原表提交，未确认前不建单', async () => {
  const workbooks = {brand: ['商品'], platform: ['后台']};
  const selection = {brand_selection: {column: 'D'}, platform_selection: {column: 'F'}};
  const request = vi.fn().mockResolvedValueOnce(Response.json({items: []}))
    .mockResolvedValueOnce(Response.json({workbooks})).mockResolvedValueOnce(Response.json({workbooks, selection}))
    .mockResolvedValueOnce(Response.json({items: []})).mockResolvedValueOnce(Response.json({...done, operation: 'fixed-price-custom'}));
  vi.stubGlobal('fetch', request);
  launch();
  fireEvent.change(await screen.findByLabelText('复核类型'), {target: {value: 'fixed-price'}});
  fireEvent.click(screen.getByLabelText('自定义价格列'));
  for (const name of ['品牌原表', '平台导出表']) {
    fireEvent.change(screen.getByLabelText(name), {target: {files: [new File([name], name + '.xlsx')]}});
  }
  fireEvent.click(screen.getByText('预览原表'));
  fireEvent.change(await screen.findByLabelText('原表价格列'), {target:{value:'d'}});
  fireEvent.change(screen.getByLabelText('平台价格列'), {target:{value:'f'}});
  fireEvent.click(screen.getByText('预览所选范围'));
  fireEvent.click(await screen.findByLabelText(/我已核对/));
  expect(request).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByText('确认并核验'));
  await screen.findByText('存在差异');
  const {body, headers} = request.mock.calls[4][1];
  expect(body.get('operation')).toBe('fixed-price-custom');
  expect(JSON.parse(body.get('parameters'))).toMatchObject({confirmed: true, selection, brand_column: 'D', platform_column: 'F'});
  expect(headers.get('Idempotency-Key')).toBeTruthy();
});

it('建单结果未知时只查原幂等键，空清单也不能重建', async () => {
  const api = {list: vi.fn().mockResolvedValue([]), create: vi.fn().mockRejectedValue(new Error()), get: vi.fn()} as unknown as ReviewApi;
  const input = {operation: task.operation, files: {}, parameters: {}};
  await expect(create(api, employee, input, signal)).rejects.toThrow(uncertain);
  await expect(create(api, employee, input, signal)).rejects.toThrow(uncertain);
  expect(api.create).toHaveBeenCalledTimes(1);
  expect(api.list).toHaveBeenLastCalledWith(vi.mocked(api.create).mock.calls[0][1]);
  vi.mocked(api.list).mockResolvedValue([done]);
  vi.mocked(api.get).mockResolvedValue(done);
  expect(await recover(api, employee)).toEqual(done);
  expect(localStorage.length).toBe(0);
});

it('找回采集中原单，禁取消且回传中断不重发', async () => {
  const api = {list: vi.fn().mockResolvedValue([task]), get: vi.fn().mockResolvedValue(task),
    capture: vi.fn().mockRejectedValue(new Error()), change: vi.fn()} as unknown as ReviewApi;
  expect(await recover(api, employee)).toEqual(task);
  expect(canCancel(task)).toBe(false);
  await expect(advance(api, employee, task, 'cancel', signal)).rejects.toThrow();
  expect(api.change).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++) await expect(advance(api, employee, task, 'capture', signal, [{id: 1}])).rejects.toThrow();
  expect(api.capture).toHaveBeenCalledTimes(1);
  expect(localStorage.length).toBe(1);
});

it('任务列表须与详情逐项对应，缺失或错号不能完成', () => {
  const state = appendPage(task, {status:'preview', kind:'web-tasks', total:1, count:1, rows:[{id:'1', name:'活动', state:'生效中'}]});
  expect(state.records).toHaveLength(0);
  const detail = {id:'2', title:'活动', message:'内容', startTime:'2026-11-01', endTime:'2026-11-02'};
  expect(() => appendPage(task, {status:'preview', kind:'web-detail', detail}, state)).toThrow();
  expect(appendPage(task, {status:'preview', kind:'web-detail', detail:{...detail, id:'1'}}, state).records)
    .toMatchObject([{id:'1', speech:'内容', status:'生效中'}]);
});

it('从原单采集列表和详情，只回传一次完整记录', async () => {
  const prepared = {...task, state:'PREPARED'};
  const request = vi.fn().mockResolvedValueOnce(Response.json({items:[prepared]}))
    .mockResolvedValueOnce(Response.json(prepared)).mockResolvedValueOnce(Response.json(prepared))
    .mockResolvedValueOnce(Response.json(task)).mockResolvedValueOnce(Response.json(task))
    .mockResolvedValueOnce(Response.json(task)).mockResolvedValueOnce(Response.json(done));
  vi.stubGlobal('fetch', request);
  const pages = [
    {kind:'web-tasks', total:1, count:1, rows:[{id:null, name:'活动', state:'生效中'}]},
    {kind:'web-detail', detail:{id:'1', title:'活动', message:'内容', startTime:'2026-11-01', endTime:'2026-11-01'}},
  ];
  const rpc = vi.spyOn(window, 'postMessage').mockImplementation(message => {
    const {namespace, requestId} = message;
    window.dispatchEvent(new MessageEvent('message', {source: window, origin: window.location.origin, data:{
      kind:'OPS_WORKSTATION_RPC_RESULT_V1', namespace, requestId, ok:true,
      data:{status:'preview', complete:false, ...pages.shift()},
    }}));
  });
  launch();
  fireEvent.click(await screen.findByText('连接插件并采集'));
  const next = await screen.findByText('继续原单采集');
  expect(screen.queryByText('取消原单')).toBeNull();
  expect(request).toHaveBeenCalledTimes(4);
  fireEvent.click(next);
  await screen.findByText('存在差异');
  expect(rpc).toHaveBeenCalledWith(expect.objectContaining({action:'read', namespace:'columbia-review'}), window.location.origin);
  expect(request.mock.calls[6][0]).toMatch(/tasks\/task-1\/capture$/);
  expect(JSON.parse(request.mock.calls[6][1].body)).toMatchObject({collection_complete:true, records:[{id:'1', speech:'内容'}]});
  expect(request).toHaveBeenCalledTimes(7);
});

it('两券选品分页去重并保留页码和价格', () => {
  const coupon = {...task, operation:'coupon' as const};
  const start = appendPage(coupon, {status:'preview', kind:'coupon', count:2, total:2,
    rows:[{id:'68114886', name:'满2000减200'}, {id:'68116882', name:'满1000减100'}]});
  const page = {status:'preview' as const, kind:'coupon-products' as const, total:2, count:1, rows:[{id:'1', name:'商品', price:'50'}]};
  const first = appendPage(coupon, page, start);
  expect(() => appendPage(coupon, page, first)).toThrow();
  const next = appendPage(coupon, {...page, rows:[{id:'2', name:'商品2', price:'40'}]}, first);
  expect(next.records).toMatchObject([{pages:2, products:[{page:1, price:'50'}, {page:2, price:'40'}]}]);
  expect(appendPage(coupon, {...page, total:1}, next).records).toHaveLength(2);
});

it('每次向 Core 请求独立下载授权，验证大小和 SHA-256 后才交付', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const request = vi.fn(async (url: string, _init: RequestInit) => url.endsWith('/access-authorizations')
    ? Response.json({file_id:file.file_id, authorization_id:'grant'}) : new Response('abc'));
  vi.stubGlobal('fetch', request);
  const api = reviewApi(signal);
  await expect(api.download({...done, report:file}, 'report')).resolves.toMatchObject({name:file.name});
  await expect(api.download({...done, report:{...file, size:4}}, 'report')).rejects.toThrow('校验');
  await expect(api.download({...done, report:{...file, sha256:'0'.repeat(64)}}, 'report')).rejects.toThrow('校验');
  const keys = request.mock.calls.filter(([url]) => url.endsWith('/access-authorizations'))
    .map(([, init]) => new Headers(init.headers).get('Idempotency-Key'));
  expect(new Set(keys).size).toBe(3);
  expect(request.mock.calls[1][0]).toContain('/api/core/v1/files/file-1/content?');
});

it('授权过期提示保留期，移除下载入口，保留核心摘要', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({detail:'FILE_RETENTION_EXPIRED'}, {status:410})));
  render(<ColumbiaResultView task={{...done, report:file}}/>);
  fireEvent.click(screen.getByText('下载复查报告'));
  await waitFor(() => expect(screen.getByText(/180 天/)).toBeTruthy());
  expect(screen.queryByText('下载复查报告')).toBeNull();
  expect(screen.getByText('存在差异')).toBeTruthy();
});

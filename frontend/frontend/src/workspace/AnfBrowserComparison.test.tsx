import React from 'react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import * as anf from '../api/anfReview';
import * as starts from '../api/anfReviewStart';
import AnfReviewPreparation from './AnfReviewPreparation';
import AnfBrowserComparison from './AnfBrowserComparison';

const scope: anf.AnfScope = {brand_id: 'e4df136a99874a164cf5910e8f8921c9', employee_id: 'fixture-user',
  application_id: anf.anfApplication, shop_id: 'ANF0S01'};
const activityId = 'P33659';
const preparation: anf.AnfPreparation = {task_id: 'fixture-task', key: 'fixture-key',
  employee_id: scope.employee_id, original_state: 'VERIFIED'};
const preview: anf.AnfPreview = {
  scope: {brand: 'ANF', brand_id: scope.brand_id, application_id: scope.application_id, shop_id: scope.shop_id},
  preparation, preview_sha256: 'a'.repeat(64), standard_sha256: 'b'.repeat(64),
  file_name: 'fixture.xlsx', file_size: 12, additive_checked: false,
  sheets: [{sheet_name: '原表', data_rows: 3, matched_rows: 3, unique_count: 3, is_baseline: false,
    price_flags: ['RL'], applied_filters: []}],
};
const capture = {brand: 'ANF', activity_id: activityId, shop_id: scope.shop_id, total: 3,
  pages: [{number: 1, codes: ['0001', '0002']}, {number: 2, codes: ['0003']}],
  first_codes: ['0001', '0002'], last_codes: ['0003']};
const sheet = {sheet_name: '原表', file_product_rows: 3, file_unique_count: 3, backend_record_count: 3,
  backend_unique_count: 3, matched_count: 3, missing_in_activity: [], extra_in_activity: [], status: 'MATCH'};
const result = {activity_id: activityId, preview_sha256: preview.preview_sha256, label_status: 'NOT_CHECKED',
  official: false, total: 3, sheets: [sheet]};
const props = {scope, preview, activityId, busy: false, suspended: false, onRunning: vi.fn(), onDenied: vi.fn()};
const fetcher = vi.fn();
const button = () => screen.getByRole('button', {name: '用浏览器插件核对商品'}) as HTMLButtonElement;
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), {status});

function store(source = scope) {
  localStorage.setItem('ops-anf-workbook:' + anf.anfCanonical(source), JSON.stringify({
    scope: source, key: preparation.key, attempted: true, preparation,
    file: {name: preview.file_name, size: preview.file_size, sha256: preview.standard_sha256},
  }));
}
beforeEach(() => {
  vi.clearAllMocks();
  store();
  vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-ops-core-csrf=fixture');
  vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  vi.stubGlobal('fetch', fetcher.mockReset().mockImplementation(async () => response(result)));
});
afterEach(() => {
  cleanup(); localStorage.clear(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

function sent(type: string, revision = 'V1') {
  const [message, target] = vi.mocked(window.postMessage).mock.calls.at(-1)!;
  expect(target).toBe(window.location.origin);
  expect(message).toMatchObject({type: 'OPS_ANF_' + type + '_' + revision, requestId: expect.stringMatching(/^[a-f0-9]{32}$/)});
  return message.requestId as string;
}
function receive(type: string, requestId: string, fields = {}, options: MessageEventInit = {}) {
  act(() => { window.dispatchEvent(new MessageEvent('message', {origin: window.location.origin, source: window,
    data: {type: 'OPS_ANF_' + type + '_V1', requestId, ...fields}, ...options})); });
}
function start() {
  fireEvent.click(button());
  const ping = sent('PING');
  receive('READY', ping, {version: '1.0.0', extensionId:'a'.repeat(32)});
  const id = sent('COLLECT','V2');
  expect(vi.mocked(window.postMessage).mock.calls.at(-1)![0].extensionId).toBe('a'.repeat(32));
  receive('READY', ping, {version:'0.1.0'});
  expect(sent('COLLECT','V2')).toBe(id);
  return id;
}

it('原表预览后无在线电脑也能核对商品，只提交商品与原表引用，一次显示完整差异', async () => {
  vi.spyOn(anf, 'prepareAnfWorkbook').mockResolvedValue({...preview, sheets: [{name: '原表', valid: true,
    fields: {}, headers: [], estimated_rows: 3, error: null, price_flag_options: [{value: 'RL', count: 3}]}]});
  vi.spyOn(anf, 'previewAnfWorkbook').mockResolvedValue(preview);
  vi.spyOn(starts, 'reviewComputers').mockResolvedValue([]);
  const freeze = vi.spyOn(anf, 'freezeAnfWorkbook');
  fetcher.mockResolvedValueOnce(response({...result, sheets: [{...sheet, status: 'MISMATCH', matched_count: 1,
    missing_in_activity: ['0004', '0005'], extra_in_activity: ['0001', '0003']}]}));
  render(<AnfReviewPreparation scope={scope} taskName="复查" plannedTime={null} onBack={vi.fn()} onDenied={props.onDenied}/>);
  fireEvent.change(screen.getByLabelText('Excel 原表'), {target: {files: [new File(['fixture'], 'fixture.xlsx')]}});
  fireEvent.click(screen.getByRole('button', {name: '读取原表'}));
  fireEvent.click(await screen.findByRole('checkbox', {name: '原表'}));
  fireEvent.change(screen.getByLabelText('活动编号'), {target: {value: activityId}});
  fireEvent.click(screen.getByRole('button', {name: '核对原表范围'}));
  await screen.findByRole('region', {name: '原表范围预览'});
  expect((screen.getByRole('button', {name: '确认原表并创建任务'}) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole('link', {name: '下载浏览器插件'}).getAttribute('href')).toBe('/downloads');
  const id = start();
  expect(button().disabled).toBe(true);
  fireEvent.click(button());
  receive('PROGRESS', id, {message: '已读取第 1 页'});
  expect(screen.getByText('已读取第 1 页')).toBeTruthy();
  receive('RESULT', id, {ok: true, capture: {...capture, ignored: 'private', pages: capture.pages.map(p => ({...p, ignored: true}))}});
  receive('RESULT', id, {ok: true, capture});
  expect(await screen.findByText(/1 张工作表存在商品差异/)).toBeTruthy();
  expect(screen.getByText(/标签未核对/)).toBeTruthy();
  for (const summary of screen.getAllByText(/查看全部编号/)) fireEvent.click(summary);
  expect(screen.getByRole('region', {name: '原表有，活动缺少'}).textContent).toBe('0004\n0005');
  expect(screen.getByRole('region', {name: '活动有，原表没有'}).textContent).toBe('0001\n0003');
  expect(freeze).not.toHaveBeenCalled();
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [path, init] = fetcher.mock.calls[0];
  expect(path).toBe('/api/p4/v1/anf/browser-comparisons?' + anf.anfScopeQuery(scope));
  expect(init).toMatchObject({method: 'POST', credentials: 'same-origin', cache: 'no-store'});
  expect(init.headers.get('X-CSRF-Token')).toBe('fixture');
  expect(JSON.parse(init.body)).toEqual({preparation_id: preparation.task_id,
    preview_sha256: preview.preview_sha256, activity_id: activityId, capture});
  expect(window.postMessage).toHaveBeenCalledTimes(2);
  const activeId = start();
  fireEvent.change(screen.getByLabelText('活动编号'), {target: {value: 'P9'}});
  expect(sent('CANCEL')).toBe(activeId);
  expect(screen.queryByText(/存在商品差异/)).toBeNull();
  expect(screen.queryByRole('region', {name: '浏览器商品核对'})).toBeNull();
});

it('只接受同源、同窗口、当前请求，HCO 切回中台重新核权后再提交', async () => {
  const hco = {...scope, brand_id: 'ac21743329a6a4f80f7be4438c19c5ef', shop_id: 'HCO0S01'};
  store(hco);
  const hcoProps = {...props, scope: hco, preview: {...preview,
    scope: {...preview.scope, brand: 'HCO' as const, shop_id: hco.shop_id, brand_id: hco.brand_id}}};
  const view = render(<AnfBrowserComparison {...hcoProps}/>);
  fireEvent.click(button());
  const ping = sent('PING');
  const ready = {version: '0.1.0'};
  receive('READY', ping, ready, {origin: 'https://other.invalid'});
  receive('READY', ping, ready, {source: null});
  receive('READY', 'bad', ready);
  expect(window.postMessage).toHaveBeenCalledTimes(1);
  receive('READY', ping, ready);
  const id = sent('COLLECT');
  expect(id).not.toBe(ping);
  expect(window.postMessage).toHaveBeenLastCalledWith({type: 'OPS_ANF_COLLECT_V1', requestId: id,
    brand: 'HCO', activityId, preparation_id: preparation.task_id, preview_sha256: preview.preview_sha256}, window.location.origin);
  const fields = {ok: true, capture: {...capture, brand: 'HCO', shop_id: hco.shop_id}};
  receive('RESULT', ping, fields);
  receive('RESULT', id, fields, {origin: 'https://other.invalid'});
  receive('RESULT', id, fields, {source: null});
  expect(button().disabled).toBe(true);
  view.rerender(<AnfBrowserComparison {...hcoProps} suspended/>);
  receive('RESULT', id, fields);
  await act(async () => {});
  expect(fetcher).not.toHaveBeenCalled();
  view.rerender(<AnfBrowserComparison {...hcoProps}/>);
  expect(await screen.findByText(/商品编号一致/)).toBeTruthy();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('插件缺失、旧版、无进展和总时长超限均可重新连接，迟到消息无效', async () => {
  vi.useFakeTimers();
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  render(<AnfBrowserComparison {...props}/>);
  fireEvent.click(button());
  await advance(4000);
  expect(screen.getByRole('alert').textContent).toContain('安装或更新插件');
  fireEvent.click(button());
  receive('READY', sent('PING'), {version: '0.0.1'});
  await advance(0);
  expect(screen.getByRole('alert').textContent).toContain('最新版插件');
  const stale = start();
  await advance(90000);
  expect(sent('CANCEL')).toBe(stale);
  expect(screen.getByRole('alert').textContent).toContain('超时');
  const id = start();
  receive('RESULT', stale, {ok: true, capture});
  for (let minute = 1; minute < 15; minute++) {
    await advance(60000);
    receive('PROGRESS', id, {message: '已读取第 ' + minute + ' 页'});
    expect(button().disabled).toBe(true);
  }
  await advance(60000);
  expect(sent('CANCEL')).toBe(id);
  expect(screen.getByRole('alert').textContent).toContain('超时');
  expect(fetcher).not.toHaveBeenCalled();
});

it.each(['unmount', 'pagehide', 'portal-auth-expired', 'storage', 'brand', 'preview'])(
  '离开、身份失效或原表变更时仅取消当前读取，拒绝迟到响应 %s', async reason => {
    const view = render(<AnfBrowserComparison {...props}/>);
    const id = start();
    if (reason === 'unmount') view.unmount();
    else if (reason === 'brand') view.rerender(<AnfBrowserComparison {...props} scope={{...scope, brand_id: 'other'}}/>);
    else if (reason === 'preview') view.rerender(<AnfBrowserComparison {...props} preview={{...preview, preview_sha256: 'c'.repeat(64)}}/>);
    else {
      if (reason === 'storage') localStorage.clear();
      act(() => { window.dispatchEvent(new Event(reason)); });
    }
    expect(window.postMessage).toHaveBeenLastCalledWith({type: 'OPS_ANF_CANCEL_V1', requestId: id}, window.location.origin);
    receive('RESULT', id, {ok: true, capture});
    await act(async () => {});
    expect(fetcher).not.toHaveBeenCalled();
    expect(props.onRunning).toHaveBeenLastCalledWith(false);
    expect(window.postMessage).toHaveBeenCalledTimes(3);
  });

it.each([
  {shop_id: 'other'}, {activity_id: 'P7'}, {brand: 'HCO'}, {total: 0}, {last_codes: ['bad']},
  {pages: [{number: 1, codes: ['0001', '0002']}, {number: 3, codes: ['0003']}]},
])('插件返回错店、错活动或残缺商品时不提交 %j', async patch => {
  render(<AnfBrowserComparison {...props}/>);
  receive('RESULT', start(), {ok: true, capture: {...capture, ...patch}});
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([
  {official: true}, {label_status: 'CHECKED'}, {total: 9}, {activity_id: 'P7'}, {preview_sha256: 'c'.repeat(64)},
  {sheets: []}, {sheets: [{...sheet, sheet_name: '其他'}]}, {sheets: [{...sheet, matched_count: 0}]},
  {sheets: [{...sheet, status: 'MISMATCH'}]}, {sheets: [{...sheet, missing_in_activity: ['0001']}]},
])('拒绝无法和原表、采集数量、差异明细相互印证的结果 %j', async patch => {
  fetcher.mockResolvedValueOnce(response({...result, ...patch}));
  render(<AnfBrowserComparison {...props}/>);
  receive('RESULT', start(), {ok: true, capture});
  expect((await screen.findByRole('alert')).textContent).toContain('未能核实商品差异');
  expect(screen.queryByText(/商品编号一致/)).toBeNull();
});

it('插件明确失败、其他页面变更原表和撤权均不保留成功结果', async () => {
  fetcher.mockResolvedValueOnce(response({detail: 'PERMISSION_DENIED'}, 403));
  render(<AnfBrowserComparison {...props}/>);
  receive('RESULT', start(), {ok: false, message: '请先登录先锋。'});
  expect((await screen.findByRole('alert')).textContent).toContain('请先登录先锋');
  receive('RESULT', start(), {ok: true, capture});
  expect((await screen.findByRole('alert')).textContent).toContain('权限已失效');
  expect(props.onDenied).toHaveBeenCalledOnce();
  const id = start();
  localStorage.clear();
  receive('RESULT', id, {ok: true, capture});
  expect((await screen.findByRole('alert')).textContent).toContain('重新读取原表');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('切换品牌会终止进行中的比对，保留旧响应也不会在另一品牌展示', async () => {
  let resolve!: (response: Response) => void;
  fetcher.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }));
  const view = render(<AnfBrowserComparison key="original" {...props}/>);
  receive('RESULT', start(), {ok: true, capture});
  await act(async () => {});
  const signal = fetcher.mock.calls[0][1].signal;
  view.rerender(<AnfBrowserComparison key="changed" {...props}/>);
  expect(signal.aborted).toBe(true);
  await act(async () => resolve(response(result)));
  expect(screen.queryByText(/商品编号一致/)).toBeNull();
  expect(button().disabled).toBe(false);
});

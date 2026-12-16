import { webcrypto } from 'node:crypto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bioreApp, bioreBrand, type ReviewTask } from '../api/p4';
import BioreSourceReview from './BioreSourceReview';
import { submissionKey } from './bioreSourceSubmission';

const task: ReviewTask = {
  employee_id: 'fixture', brand_id: bioreBrand, application_id: bioreApp,
  task_id: 'a'.repeat(32), standard_sha256: 'b'.repeat(64), calculation_owner: 'functions',
};
const identity = {task_id: task.task_id, standard_sha256: task.standard_sha256, request_id: 'c'.repeat(32)};
const merchant = [{item_id: '900001', price: 'fixture-price'}];
const oms = {pages: [{code: 'fixture-order'}]};
const packet = {...identity, entries: merchant, pending_sources: ['merchant', 'oms']};
const saved = {...identity, scope: 'seller_price_and_oms_order_gifts', whole_task_complete: false,
  archive_eligible: false, final_status: 'SOURCE_UNAUTHENTICATED',
  sources: {merchant: 'PARTIAL', oms: 'NOT_RECEIVED'}, report: {results: []}};
const denied = vi.fn();
const renderTask = (row = task, canWrite = true) =>
  render(<BioreSourceReview task={row} canWrite={canWrite} onDenied={denied}/>);
const input = () => screen.getByLabelText(/选择千牛/) as HTMLInputElement;
const click = (name: string) => fireEvent.click(screen.getByRole('button', {name}));
const submit = (facts: object = {merchant}, ids = identity) => {
  const text = JSON.stringify({...ids, facts});
  const file = Object.assign(new File([text], 'receipt.json'), {text: async () => text});
  fireEvent.change(input(), {target: {files: [file]}});
  click('提交回执并核对');
};

function server(upload: () => Response, read = () => Response.json(saved)) {
  const calls: string[] = [];
  const packets = vi.fn((): Response | Promise<Response> => Response.json(packet));
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
    const endpoint = '/api/p4/v2/tasks/' + task.task_id + '/source-review';
    if (path === endpoint + '/requests') {
      calls.push('packet');
      return packets();
    }
    expect(path).toBe(endpoint);
    calls.push(init.method!);
    if (init.method === 'GET') return read();
    expect(init.body).toBeInstanceOf(File);
    return upload();
  }));
  return {calls, packets};
}

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL() { return 'blob:fixture'; }
    static revokeObjectURL() {}
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const offline = () => { throw new TypeError('offline'); };

it.each([200, 403])('keeps a cross-batch 200 locked despite the subsequent GET (%s)', async status => {
  const {calls} = server(() => Response.json({...saved, request_id: 'd'.repeat(32)}),
    () => Response.json(saved, {status}));
  renderTask();
  submit();
  await screen.findByRole('alert');
  expect(input().disabled).toBe(true);
  expect(localStorage.getItem(submissionKey(task))).toBeTruthy();
  expect(screen.queryByText(/已收到本次核对结果/)).toBeNull();
  expect(calls).toEqual(['packet', 'POST', 'GET']);
});

it('shows an unbound POST response as cumulative only, preserving the pending marker', async () => {
  const {calls} = server(() => Response.json({...saved, request_id: undefined}));
  renderTask();
  submit();
  await screen.findByText(/仅展示本任务已保存的累计结果/);
  expect(screen.getByText(/已收到部分商品/)).toBeTruthy();
  expect(input().disabled).toBe(true);
  expect(localStorage.getItem(submissionKey(task))).toBeTruthy();
  expect(calls).toEqual(['packet', 'POST']);
});

it.each([401, 403, 404, 422])('never interprets HTTP %s with UNKNOWN as a rejected upload', async status => {
  const {calls} = server(() => Response.json({outcome:'UNKNOWN'}, {status}));
  renderTask();
  submit();
  await screen.findByRole('alert');
  expect(input().disabled).toBe(true);
  expect(localStorage.getItem(submissionKey(task))).toBeTruthy();
  expect(screen.queryByText(/回执未提交/)).toBeNull();
  if (status !== 422) expect(denied).toHaveBeenCalledOnce();
  expect(calls).toEqual(status === 422 ? ['packet','POST','GET'] : ['packet','POST']);
});

it('honors an explicit UNKNOWN even when the response contains a conflict code', async () => {
  const {calls} = server(() => Response.json({
    detail:{code:'BIORE_SOURCE_RECEIPT_CONFLICT'}, error:{outcome:'UNKNOWN'},
  }, {status:409}));
  renderTask();
  submit();
  await screen.findByRole('alert');
  expect(input().disabled).toBe(true);
  expect(calls).toEqual(['packet','POST','GET']);
});

it.each([200, 404, 403])('never reopens upload from an older report or a missing record (%s)', async status => {
  const {calls} = server(offline, () => Response.json(saved, {status}));
  renderTask();
  submit();
  expect((await screen.findByRole('alert')).textContent).toContain('本次提交结果待确认');
  expect(input().disabled).toBe(true);
  if (status === 403) expect(denied).toHaveBeenCalledOnce();
  if (status === 200) expect(screen.getByText(/已收到部分商品/)).toBeTruthy();
  if (status === 404) expect(screen.getByText(/暂未查到/)).toBeTruthy();
  click('读取已保存结果');
  await screen.findByRole('alert');
  expect(calls).toEqual(['packet', 'POST', 'GET', 'GET']);
  expect(input().disabled).toBe(true);
});

it.each([
  () => {throw new DOMException('timeout', 'TimeoutError');},
  () => Response.json({}, {status: 503}),
  () => Response.json({...saved, standard_sha256: 'e'.repeat(64)}),
  () => new Response('bad json'),
])('keeps ambiguous writes locked when readback fails, even on reopen', async upload => {
  const {calls} = server(upload, offline);
  const view = renderTask();
  submit();
  await screen.findByRole('alert');
  view.unmount();
  const marker = localStorage.getItem(submissionKey(task));
  expect(marker).toBeTruthy();
  expect(marker).not.toMatch(/900001|fixture-price/);
  const colleague = renderTask({...task, employee_id: 'other'});
  expect(input().disabled).toBe(false);
  colleague.unmount();
  const other = renderTask({...task, standard_sha256: 'f'.repeat(64)});
  expect(input().disabled).toBe(false);
  other.unmount();
  renderTask();
  expect(input().disabled).toBe(true);
  expect(calls).toEqual(['packet', 'POST', 'GET']);
});

it('only accepts other missing items from the same batch and never replays the first receipt', async () => {
  const {calls, packets} = server(vi.fn(() => Response.json(saved)).mockImplementationOnce(offline));
  renderTask();
  submit();
  await screen.findByRole('alert');
  const missing = {...packet, pending_sources: ['oms'], entries: []};
  packets.mockImplementationOnce(() => Response.json({...missing, request_id: 'e'.repeat(32)}));
  click('下载本次采集单');
  await screen.findByText(/采集批次不一致/);
  expect(input().disabled).toBe(true);
  packets.mockImplementation(() => Response.json(missing));
  click('下载本次采集单');
  await screen.findByText('仅需补交订单加赠回执。');
  expect(input().disabled).toBe(false);
  submit();
  await screen.findByText(/不在待采集清单/);
  submit({oms});
  await screen.findByText(/已收到本次核对结果/);
  expect(calls).toEqual(['packet','POST','GET','packet','packet','packet','packet','POST']);
  expect(localStorage.getItem(submissionKey(task))).toBeNull();
});

it.each([
  {...packet, entries: [], pending_sources: ['oms']},
  {...packet, pending_sources: ['merchant']},
  {...packet, pending_sources: undefined},
])('keeps mixed receipts blocked when any submitted item may be in flight', async next => {
  const {calls, packets} = server(offline);
  renderTask();
  submit({merchant, oms});
  await screen.findByRole('alert');
  packets.mockImplementation(() => Response.json(next));
  click('下载本次采集单');
  await screen.findByText(/无法排除重复提交/);
  expect(input().disabled).toBe(true);
  expect(calls).toEqual(['packet','POST','GET','packet']);
});

it('allows another item on the same channel but closes the picker when the list is empty', async () => {
  const {packets} = server(offline);
  renderTask();
  submit();
  await screen.findByRole('alert');
  packets.mockImplementationOnce(() => Response.json({...packet, entries:[{item_id:'900002'}]}));
  click('下载本次采集单');
  await screen.findByText(/请按本次采集单提交/);
  expect(input().disabled).toBe(false);
  packets.mockImplementationOnce(() => Response.json({...packet, entries:[], pending_sources:[]}));
  click('下载本次采集单');
  await screen.findByText(/已无待补项目/);
  expect(input().disabled).toBe(true);
});

it('does not submit foreign or invalid files and preserves the existing conflict guidance', async () => {
  const {calls} = server(() => Response.json({detail:{code:'BIORE_SOURCE_RECEIPT_CONFLICT'}}, {status:409}));
  renderTask();
  submit({merchant}, {...identity, task_id: 'foreign'});
  await screen.findByText(/回执与本次任务/);
  submit({});
  await screen.findByText(/未找到有效/);
  expect(calls).toEqual([]);
  submit();
  await screen.findByText(/已保留原件/);
  expect(input().disabled).toBe(false);
  expect(calls).toEqual(['packet','POST']);
});

it('aborts a pending preflight after suspension and clears the selected receipt', async () => {
  const {calls, packets} = server(offline);
  let finish!: (response: Response) => void;
  const response = new Promise<Response>(resolve => {finish = resolve;});
  packets.mockImplementationOnce(() => response);
  const view = renderTask();
  submit();
  await waitFor(() => expect(calls).toEqual(['packet']));
  view.rerender(<BioreSourceReview task={task} canWrite={false} onDenied={denied}/>);
  finish(Response.json(packet));
  view.rerender(<BioreSourceReview task={task} canWrite onDenied={denied}/>);
  expect((screen.getByRole('button', {name: '提交回执并核对'}) as HTMLButtonElement).disabled).toBe(true);
  expect(calls).toEqual(['packet']);
});

it('does not send the file if the browser cannot save its pending marker', async () => {
  const {calls} = server(offline);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {throw new DOMException('QuotaExceededError');});
  renderTask();
  submit();
  await screen.findByText(/无法核对本机提交记录/);
  expect(input().disabled).toBe(true);
  expect(calls).toEqual(['packet']);
});

it('prevents a second open view from uploading the same file before its first response', async () => {
  const {calls, packets} = server(offline);
  renderTask();
  packets.mockImplementation(() => {
    localStorage.setItem(submissionKey(task), 'pending-in-other-view');
    return Response.json(packet);
  });
  submit();
  await screen.findByText(/未上传回执/);
  expect(input().disabled).toBe(true);
  expect(calls).toEqual(['packet']);
});

it('reopens upload only on confirmed rejection, with no replay', async () => {
  const {calls} = server(() => Response.json({outcome:'NOT_APPLIED'}, {status:503}));
  renderTask();
  submit();
  await screen.findByText(/回执未提交/);
  expect(input().disabled).toBe(false);
  expect(calls).toEqual(['packet','POST']);
});

it('keeps a recoverable size rejection separate from an uncertain upload', async () => {
  const {calls} = server(() => Response.json({detail:'FILE_SIZE_LIMIT'}, {status:413}));
  renderTask();
  submit();
  await screen.findByText(/请缩小采集范围/);
  expect(input().disabled).toBe(false);
  expect(calls).toEqual(['packet','POST']);
});

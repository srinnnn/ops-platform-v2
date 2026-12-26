import {webcrypto} from 'node:crypto';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {bioreApi, expired, sha256} from './api';
import {BIORE_BRAND_ID, BIORE_REVIEW_APPLICATION_ID, BIORE_EXECUTION_CONTRACT} from './constants';
import BioreMappingForm from './BioreMappingForm';
import BioreResultView from './BioreResultView';
import BioreLaunchPanel from './BioreLaunchPanel';
import {ledgerKey, prepare, recover, runReview} from './recovery';
import {bioreWorkbenchRegistration} from './registration';
import type {Mapping, Task} from './types';

const employee = 'operator';
const scope = {brandId: BIORE_BRAND_ID, applicationId: BIORE_REVIEW_APPLICATION_ID, moduleId: 'P4'};
const mapping: Mapping = {sheet: '机制表', header_row: 1, start_row: 2, end_row: 3, item_id_column: 1, price_column: 2,
  no_coupon: true, no_sku: true, no_fixed_gift: true, no_order_gift: false};
const task: Task = {brand_id: scope.brandId, application_id: scope.applicationId, employee_id: employee,
  execution_contract: BIORE_EXECUTION_CONTRACT, task_id: 'current', state: 'COLLECTING', original_ready: true,
  plan: {mapping, entries: [{item_id: '123456', sku_id: '98765'}]}};
const report: Task = {...task, task_id: 'previous', state: 'COMPLETED', results: [
  {category: 'fixed_gift', reason: '请核对固定赠品', status: 'FAIL', result_id: 'a'},
  {category: 'order_gift', reason: '请核对加赠', status: 'UNKNOWN', result_id: 'b',
    expected: '100', actual: {threshold: '150', gifts: [{name: '试用装'}]}},
]};
const signal = new AbortController().signal;
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {status});
const api = () => bioreApi(employee, signal);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

it('仅匹配本应用的两个复查入口', () => {
  const match = bioreWorkbenchRegistration.matchEntry!;
  for (const entry of ['PORTABLE_REVIEW', 'P4_COLLECTOR_REVIEW']) {
    expect(match({...scope, entry})).toBe(true);
    expect(match({...scope, entry, brandId: 'unknown'})).toBe(false);
    expect(match({...scope, entry, moduleId: 'P1'})).toBe(false);
  }
  expect(match({...scope, entry: 'unknown'})).toBe(false);
});

it('缺项须手动声明，修改列、行、加赠表或机制表均撤销确认', () => {
  const submit = vi.fn();
  const sheet = {name: '机制表', sample_rows: [['商品', '金额'], ['123456', '12']], suggested_mapping: mapping, missing: []};
  render(<BioreMappingForm disabled={false} onConfirm={submit} inspection={{sheets: [sheet, {...sheet, name: '加赠'}]}}/>);
  const confirm = screen.getByLabelText(/已确认工作表/) as HTMLInputElement;
  expect(confirm.disabled).toBe(true);
  for (const label of ['无优惠券', '无固定赠品', '无SKU']) fireEvent.click(screen.getByLabelText(label));
  for (const [label, value] of [['活动价列', 'ab'], ['结束行', '2'], ['加赠规则工作表（可选）', '加赠']]) {
    fireEvent.click(confirm);
    expect(confirm.checked).toBe(true);
    fireEvent.change(screen.getByLabelText(label), {target: {value}});
    expect(confirm.checked).toBe(false);
  }
  fireEvent.click(confirm);
  fireEvent.click(screen.getByText('开始复查'));
  expect(submit).toHaveBeenCalledWith({...mapping, end_row: 2, price_column: 28, order_gift_sheet: '加赠'});
  fireEvent.change(screen.getByLabelText('机制工作表'), {target: {value: '加赠'}});
  expect(confirm.checked).toBe(false);
});

it('建单断线后只按原幂等键核查，查无结果仍保留记录', async () => {
  const request = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValueOnce(json({status: 'NOT_FOUND'}));
  vi.stubGlobal('fetch', request);
  await expect(prepare(api(), employee, new File(['a'], 'test.xlsx'), mapping, signal)).rejects.toThrow('保留原单');
  const key = request.mock.calls[0][1].headers.get('Idempotency-Key');
  expect(request.mock.calls[1][0]).toContain('idempotency_key=' + key);
  expect(localStorage.getItem(ledgerKey(employee))).toContain(key);
  request.mockResolvedValueOnce(json({items: [task], next_cursor: null})).mockResolvedValueOnce(json({status: 'FOUND', task}));
  expect((await recover(api(), employee, signal)).canRead).toBe(false);
  expect(request.mock.calls.filter(([, opts]) => opts.method === 'POST')).toHaveLength(1);
});

it('缺少本地记录时从列表恢复，浏览报告不替换在途任务且不可取消', async () => {
  vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: object, run: (lock: object) => void) => run({})}});
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({items: [task, report], next_cursor: null}))
    .mockResolvedValueOnce(json(task)).mockResolvedValueOnce(json(report)));
  render(<BioreLaunchPanel employee={employee} isSuperadmin={false} brandId={scope.brandId} application={{
    application_id: scope.applicationId, module_id: 'P4', actions: ['execute'], revision: 1, active: true, name: '复查',
  }} entry="PORTABLE_REVIEW" taskName="" plannedTime={null} reminderTime={null} sensitive={false} templateId="" notify={false}/>);
  await screen.findByText('任务编号 current');
  fireEvent.click(screen.getByText('历史复查报告'));
  fireEvent.click(screen.getByRole('button', {name: /previous/}));
  await screen.findByText('商品固定赠品');
  expect(screen.getByText('任务编号 current')).toBeTruthy();
  expect(screen.queryByText('取消本次复查')).toBeNull();
  expect(screen.queryByLabelText(/活动机制表/)).toBeNull();
  await expect(runReview(api(), task, signal, 'cancel', vi.fn())).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('恢复只读采集并按商品回传，回传中断后不再采集或写入', async () => {
  localStorage.setItem(ledgerKey(employee), JSON.stringify({phase: 'READING', taskId: task.task_id}));
  vi.spyOn(window, 'postMessage').mockImplementation(message => {
    const data = message.action === 'qn.price' ? {item_id: '123456', skus: [{sku_id: '98765', price: '89'}]} :
      {page: message.payload.page, total: 0, activities: [], coupons: [], item_id: message.payload.itemId};
    window.dispatchEvent(new MessageEvent('message', {origin: location.origin, source: window, data: {
      ...message, kind: 'OPS_WORKSTATION_RPC_RESULT_V1', ok: true, data: {ok: true, data},
    }}));
  });
  const request = vi.fn().mockRejectedValueOnce(new Error('断线'));
  vi.stubGlobal('fetch', request);
  await expect(runReview(api(), task, signal, 'resume', vi.fn())).rejects.toThrow('断线');
  expect(JSON.parse(request.mock.calls[0][1].body).qianniu.items[0].common_coupon_price).toBe('89');
  request.mockResolvedValueOnce(json({items: [task], next_cursor: null})).mockResolvedValueOnce(json(task));
  expect((await recover(api(), employee, signal)).canRead).toBe(false);
  await expect(runReview(api(), task, signal, 'resume', vi.fn())).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(3);
});

it('按项登记，全部悉知须再次确认，原始告知仍可查看', async () => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const ack = {employee_id: employee, acknowledged_at: new Date().toISOString()};
  request.mockResolvedValueOnce(json({...report, acknowledgements: [{...ack, result_ids: ['a']}]}))
    .mockResolvedValueOnce(json({...report, acknowledgements: [{...ack, result_ids: ['a', 'b']}]}));
  render(<BioreResultView row={report} canExecute/>);
  fireEvent.click(screen.getAllByText('悉知')[0]);
  await screen.findByText(/1 项待悉知/);
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({result_id: 'a'});
  fireEvent.click(screen.getByText('一键悉知'));
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('确认全部悉知'));
  await screen.findByText(/0 项待悉知/);
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({confirm_all: true});
  expect(screen.getByText(/候选赠品 试用装/)).toBeTruthy();
});

it('每次下载使用新授权，文件摘要不符及过期均停止下载', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const bytes = new TextEncoder().encode('report').buffer;
  const meta = {file_id: 'report', size: bytes.byteLength, sha256: await sha256(bytes), name: 'report.zip', mime: 'application/zip'};
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.stubGlobal('URL', class extends URL { static createObjectURL() { return 'blob:verified'; } static revokeObjectURL() {} });
  for (const content of [bytes, new ArrayBuffer(bytes.byteLength)]) {
    request.mockResolvedValueOnce(json({file_id: 'report', authorization_id: 'grant'}))
      .mockResolvedValueOnce(new Response(content));
  }
  await api().download({...report, audit_file: meta}, 'audit-bundle');
  await expect(api().download({...report, audit_file: meta}, 'audit-bundle')).rejects.toThrow('校验');
  expect(request.mock.calls[0][0]).toContain('/api/core/v1/files/report/access-authorizations');
  expect(request.mock.calls[1][0]).toContain('authorization_id=grant');
  const key = (i: number) => request.mock.calls[i][1].headers.get('Idempotency-Key');
  expect(key(0)).toBeTruthy();
  expect(key(0)).not.toBe(key(2));
  request.mockResolvedValueOnce(json({detail: 'FILE_RETENTION_EXPIRED'}, 410));
  await expect(api().download(report, 'original')).rejects.toThrow(expired);
  expect(click).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(request).toHaveBeenCalledTimes(5));
});

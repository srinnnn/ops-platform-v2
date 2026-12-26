import {webcrypto} from 'node:crypto';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import type {WorkbenchLaunchContext} from '../../../workspace/appRegistry';
import {sha256} from '../api';
import {BIORE_BRAND_ID} from '../constants';
import {bioreDailyRegistration, bioreWorkbenchRegistrations} from '../registration';
import {dailyApi, expired, ledger, type Artifact, type Run} from './api';
import BioreDailyLaunchPanel from './BioreDailyLaunchPanel';
import {DailyResult} from './BioreDailyTaskDetailPanel';

const employee = 'owner';
const date = '2026-12-26';
const scope = {moduleId: 'P1', entry: 'P1_REPORT_WORKSPACE', brandId: BIORE_BRAND_ID, applicationId: 'p1-biore-daily'};
const summary = {order_amount: '120.30', visitors: 9, file_count: 2, exception_count: 0};
const task: Run = {brand_id: scope.brandId, application_id: scope.applicationId, employee_id: employee,
  task_id: 'one', state: 'COMPLETED', report_date: date, summary};
const api = () => dailyApi(employee, new AbortController().signal);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status});
const page = (...items: Run[]) => json({items, next_cursor: null});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

it('仅匹配指定的日报入口', () => {
  expect(bioreWorkbenchRegistrations.filter(reg => reg.matchEntry?.(scope))).toEqual([bioreDailyRegistration]);
  for (const key of Object.keys(scope)) expect(bioreDailyRegistration.matchEntry?.({...scope, [key]: 'unknown'})).toBe(false);
});

it('多文件预览后才建单，丢失响应后重新打开只按原键核实', async () => {
  const request = vi.fn().mockResolvedValueOnce(page())
    .mockResolvedValueOnce(json({summary, report_date: date, sources: [], exceptions: [], fingerprint: 'a'.repeat(64)}))
    .mockResolvedValueOnce(page()).mockRejectedValueOnce(new Error('timeout'));
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('navigator', {locks: {request: (_: string, _options: unknown, fn: (lock: object) => void) => fn({})}});
  const props: WorkbenchLaunchContext = {employee, brandId: scope.brandId, entry: scope.entry, isSuperadmin: false,
    application: {application_id: scope.applicationId, module_id: 'P1', name: '日报', revision: 1, active: true,
      actions: ['view', 'execute', 'file.upload', 'file.download']},
    sensitive: false, plannedTime: null, reminderTime: null, notify: false, taskName: '', templateId: ''};
  const view = render(<BioreDailyLaunchPanel {...props}/>);
  fireEvent.change(await screen.findByLabelText('报告日期'), {target: {value: date}});
  fireEvent.change(screen.getByLabelText(/日报原表/), {target: {files: [new File(['a'], 'a.xlsx'), new File(['b'], 'b.xlsx')]}});
  fireEvent.click(screen.getByText('预览日报'));
  const button = await screen.findByText('生成并归档日报');
  expect(request.mock.calls[1][1].body.getAll('file')).toHaveLength(2);
  expect(localStorage.getItem(ledger(employee))).toBeNull();
  fireEvent.click(button);
  await screen.findByRole('alert');
  const key = localStorage.getItem(ledger(employee));
  expect(key).toBeTruthy();
  expect(request.mock.calls[3][1].headers.get('Idempotency-Key')).toBe(key);
  view.unmount();
  request.mockResolvedValueOnce(page(task)).mockResolvedValueOnce(json(task));
  render(<BioreDailyLaunchPanel {...props}/>);
  await screen.findByText(/日报已生成/);
  expect(request.mock.calls[4][0]).toContain('idempotency_key=' + key);
  expect(request.mock.calls.slice(4).every(([, opts]) => opts.method === 'GET')).toBe(true);
  expect(localStorage.getItem(ledger(employee))).toBeNull();
});

it('原单无记录和账号不符都不能认作完成', async () => {
  const request = vi.fn().mockResolvedValueOnce(page()).mockResolvedValueOnce(json({...task, employee_id: 'other'}));
  vi.stubGlobal('fetch', request);
  await expect(api().lookup('pending')).rejects.toThrow('原单');
  await expect(api().detail(task.task_id)).rejects.toThrow('原单');
});

it('下载逐次授权，摘要不符或留档到期时不保存', async () => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('URL', class extends URL { static createObjectURL() { return 'blob:verified'; } static revokeObjectURL() {} });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const bytes = new TextEncoder().encode('report').buffer;
  const file: Artifact = {file_id: 'report', size: bytes.byteLength, sha256: await sha256(bytes), name: '日报.xlsx', kind: 'report'};
  const row = {...task, files: [file]};
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  for (const body of [bytes, new ArrayBuffer(bytes.byteLength)]) {
    request.mockResolvedValueOnce(json({file_id: 'report', authorization_id: 'grant'}))
      .mockResolvedValueOnce(new Response(body));
  }
  await api().download(row, file);
  await expect(api().download(row, file)).rejects.toThrow('校验');
  expect(request.mock.calls[0][0]).toContain('/api/core/v1/files/report/access-authorizations');
  expect(request.mock.calls[1][0]).toContain('authorization_id=grant');
  const key = (n: number) => request.mock.calls[n][1].headers.get('Idempotency-Key');
  expect(key(0)).not.toBe(key(2));
  request.mockResolvedValueOnce(json({error: {code: 'FILE_RETENTION_EXPIRED'}}, 410));
  await expect(api().download(row, file)).rejects.toThrow(expired);
  render(<DailyResult row={{...row, retention_state: 'DETAIL_PRUNED'}} canDownload/>);
  expect(screen.getByText(expired)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
  await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
});

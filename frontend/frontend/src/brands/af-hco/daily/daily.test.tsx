import {createHash, webcrypto} from 'node:crypto';
import {cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {resolveLaunchRegistration} from '../../../workspace/appRegistry';
import {AF_BRAND_ID, HCO_BRAND_ID, retentionNotice} from '../constants';
import {afHcoWorkbenchRegistrations} from '../registration';
import AfHcoDailyLaunchPanel from './AfHcoDailyLaunchPanel';
import AfHcoDailyTaskDetailPanel from './AfHcoDailyTaskDetailPanel';
import {downloadDailyFile} from './api';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const application = {application_id: 'p1-af-hco-daily', module_id: 'P1', name: '每日报数', active: true,
  actions: ['view', 'file.download', 'execute', 'file.upload'], revision: 1};
const entry = 'P1_REPORT_WORKSPACE';
const report = {application_id: application.application_id, brand_id: AF_BRAND_ID, report_date: '2026-10-28',
  state: 'PARTIAL', report_text: '报数原稿', prior_error: '未提供同期文件'};
const row = {...report, execution_id: 'exec', task_id: 'task', created_at: '2026-10-29'};

it('限定两个店铺、P1 报表入口和应用', () => {
  const scope = {brandId: AF_BRAND_ID, applicationId: application.application_id, moduleId: 'P1', entry};
  for (const brandId of [AF_BRAND_ID, HCO_BRAND_ID]) {
    expect(resolveLaunchRegistration({...scope, brandId}, afHcoWorkbenchRegistrations)?.id).toBe('af-hco-daily');
  }
  for (const change of [{moduleId: 'P4'}, {brandId: 'invalid'}, {entry: 'PAIRED_REVIEW'}, {applicationId: 'other'}]) {
    expect(resolveLaunchRegistration({...scope, ...change}, afHcoWorkbenchRegistrations)).toBeNull();
  }
});

it('先校验原表，超时后只继续同一单，报数文本可复制', async () => {
  const copy = vi.fn();
  vi.stubGlobal('navigator', {clipboard: {writeText: copy}});
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(report))
    .mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(Response.json({...row, employee_id: 'user'}));
  vi.stubGlobal('fetch', fetcher);
  render(<AfHcoDailyLaunchPanel employee="user" brandId={AF_BRAND_ID} isSuperadmin={false} application={application}
    entry={entry} taskName="日报" plannedTime={null} reminderTime={null} notify={false} sensitive={false} templateId=""/>);
  fireEvent.change(screen.getByLabelText('支付日'), {target: {value: report.report_date}});
  for (const kind of ['流量表', '订单表', '退款表']) {
    fireEvent.change(screen.getAllByLabelText(kind)[0], {target: {files: [new File(['xlsx'], kind + '.xlsx')]}});
  }
  fireEvent.change(screen.getByLabelText(/退款导出时间/), {target: {value: '2026-10-29T10:00'}});
  fireEvent.click(screen.getByLabelText(/我确认原表属于ANF/));
  const button = screen.getByText('校验并预览');
  fireEvent.submit(button.closest('form')!);
  const submit = await screen.findByText('生成并归档日报');
  const [path, init] = fetcher.mock.calls[0];
  expect(path).toBe('/api/p1/v1/af-hco/daily/' + AF_BRAND_ID + '/preview');
  expect(JSON.parse(init.body.get('manifest'))).toMatchObject({confirmed_store: 'ANF微信小程序旗舰店',
    files_complete: true, current: {orders: 'current-orders-0', refunds: ['current-refunds-0']}});
  fireEvent.submit(submit.closest('form')!);
  fireEvent.submit((await screen.findByText('继续原任务')).closest('form')!);
  await screen.findByText(/完整明细保留 180 天/);
  const key = fetcher.mock.calls[1][1].headers.get('Idempotency-Key');
  expect(key).toBeTruthy();
  expect(fetcher.mock.calls[2][1].headers.get('Idempotency-Key')).toBe(key);
  expect(fetcher.mock.calls[2][1].body).toBe(fetcher.mock.calls[1][1].body);
  fireEvent.click(screen.getByText('复制报数文本'));
  await screen.findByText('报数文本已复制。');
  expect(copy).toHaveBeenCalledWith('报数原稿');
});

it('裁剪后仅展示永久摘要', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({...row, retention_state: 'DETAIL_PRUNED',
    summary: {gross_sales: '110', net_sales: '100', buyers: 2, units: 4}})));
  render(<AfHcoDailyTaskDetailPanel row={row} brands={[]} application={application}/>);
  await screen.findByText(retentionNotice);
  expect(screen.getByText(/取消后 ¥100/)).toBeTruthy();
  expect(screen.queryByText('报数原稿')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it('每次重新申请员工授权，拒绝相同长度但摘要不符的文件', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const file = {slot: 'current-orders', file_id: 'f1', name: '订单.xlsx', size: 3,
    sha256: createHash('sha256').update('abc').digest('hex')};
  const fetcher = vi.fn(async (path: string, _init: RequestInit) => path.endsWith('access-authorizations')
    ? Response.json({file_id: 'f1', authorization_id: 'ticket'}) : new Response('bad'));
  vi.stubGlobal('fetch', fetcher);
  for (let i = 0; i < 2; i++)
    await expect(downloadDailyFile(AF_BRAND_ID, file, new AbortController().signal)).rejects.toThrow('与归档不符');
  const key = (i: number) => new Headers(fetcher.mock.calls[i][1].headers).get('Idempotency-Key');
  expect(key(0)).toBeTruthy();
  expect(key(2)).not.toBe(key(0));
  expect(fetcher.mock.calls[1][0]).toContain('/api/core/v1/files/f1/content?brand_id=' + AF_BRAND_ID);
});

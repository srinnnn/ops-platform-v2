import {webcrypto, createHash} from 'node:crypto';
import {cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {resolveLaunchRegistration} from '../../../workspace/appRegistry';
import {AF_BRAND_ID, HCO_BRAND_ID, retentionNotice} from '../constants';
import {afHcoWorkbenchRegistrations} from '../registration';
import AfHcoClearanceLaunchPanel from './AfHcoClearanceLaunchPanel';
import AfHcoClearanceTaskDetailPanel from './AfHcoClearanceTaskDetailPanel';
import {download} from './api';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const application = {application_id: 'p3-af-hco-clearance', module_id: 'P3', name: '清仓配置', active: true,
  actions: ['view', 'file.download', 'execute', 'file.upload'], revision: 1};
const entry = 'P3_CONFIG_WORKSPACE';
const plan = {application_id: application.application_id, brand_id: AF_BRAND_ID, category_date: '2026-12-26',
  target_category: '1226 新增 ANF 女装', read_only: true, mode: 'new', member_count: 1, excluded_count: 0,
  batches: [['KIC_1-2-3-4']], preview_sha256: 'a'.repeat(64)};
const row = {...plan, employee_id: 'owner', task_id: 'task', state: 'COMPLETED', execution_id: 'e', created_at: '2026-12-26'};

it('按模块、入口、品牌和应用匹配清仓工作台', () => {
  const scope = {brandId: AF_BRAND_ID, applicationId: application.application_id, moduleId: 'P3', entry};
  for (const brandId of [AF_BRAND_ID, HCO_BRAND_ID])
    expect(resolveLaunchRegistration({...scope, brandId}, afHcoWorkbenchRegistrations)?.id).toBe('af-hco-clearance');
  for (const diff of [{brandId: 'unknown'}, {applicationId: 'invalid'}, {moduleId: 'P4'}, {entry: 'invalid'}])
    expect(resolveLaunchRegistration({...scope, ...diff}, afHcoWorkbenchRegistrations)).toBeNull();
});

it('切换模式使预览失效，确认归档绑定预览摘要，网络失败后沿用原单', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(plan)).mockResolvedValueOnce(Response.json(plan))
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json(row));
  vi.stubGlobal('fetch', fetcher);
  render(<AfHcoClearanceLaunchPanel application={application} employee="owner" isSuperadmin={false}
    brandId={AF_BRAND_ID} entry={entry} taskName="清仓" plannedTime={null} reminderTime={null}
    notify={false} sensitive={false} templateId=""/>);
  expect(screen.getByText(/不修改 Pioneer 后台/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText(/清仓原表/), {target: {files: [new File(['x'], '清仓.xlsx')]}});
  fireEvent.change(screen.getByLabelText('分类日期'), {target: {value: plan.category_date}});
  const form = screen.getByText('校验并预览').closest('form')!;
  fireEvent.submit(form);
  await screen.findByText('确认方案并归档');
  expect(fetcher.mock.calls[0][0]).toBe('/api/p3/v1/af-hco/clearance/' + AF_BRAND_ID + '/preview');
  expect(fetcher.mock.calls[0][1].body.get('preview_sha256')).toBeNull();
  fireEvent.change(screen.getByLabelText('模式'), {target: {value: 'merge'}});
  expect(screen.getByText(/分类明细/)).toBeTruthy();
  expect(screen.queryByText('确认方案并归档')).toBeNull();
  fireEvent.change(screen.getByLabelText('模式'), {target: {value: 'new'}});
  fireEvent.submit(form);
  await screen.findByText('确认方案并归档');
  fireEvent.submit(form);
  await screen.findByText('继续原单归档');
  fireEvent.submit(form);
  await screen.findByText(/归档完成/);
  const initial = fetcher.mock.calls[2][1], retry = fetcher.mock.calls[3][1];
  expect(initial.headers.get('Idempotency-Key')).toBeTruthy();
  expect(initial.headers.get('Idempotency-Key')).toBe(retry.headers.get('Idempotency-Key'));
  expect(initial.body).toBe(retry.body);
  expect(initial.body.get('preview_sha256')).toBe(plan.preview_sha256);
});

it('裁剪后保留清仓摘要并隐藏明细与下载', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({...row, retention_state: 'DETAIL_PRUNED'})));
  render(<AfHcoClearanceTaskDetailPanel application={application} row={row} brands={[]}/>);
  await screen.findByText(retentionNotice);
  expect(screen.getByText(/纳入 1 件/)).toBeTruthy();
  expect(screen.queryByText('KIC_1-2-3-4')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it('每次下载单独授权并拒绝同长度但 SHA-256 不同的文件', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const file = {file_id: 'f', name: '清仓.xlsx', size: 3, sha256: createHash('sha256').update('abc').digest('hex')};
  const fetcher = vi.fn(async (url: string, _init: RequestInit) => url.endsWith('/access-authorizations')
    ? Response.json({file_id: 'f', authorization_id: 'ticket'}) : new Response('bad'));
  vi.stubGlobal('fetch', fetcher);
  for (let i = 0; i < 2; i++)
    await expect(download(AF_BRAND_ID, file, new AbortController().signal)).rejects.toThrow('与归档不符');
  const key = (i: number) => new Headers(fetcher.mock.calls[i][1].headers).get('Idempotency-Key');
  expect(key(0)).toBeTruthy();
  expect(key(2)).not.toBe(key(0));
  expect(fetcher.mock.calls[1][0]).toContain('/api/core/v1/files/f/content?brand_id=' + AF_BRAND_ID);
});

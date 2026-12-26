import {createHash, webcrypto} from 'node:crypto';
import {cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {resolveDetailRegistration, resolveLaunchRegistration} from '../../../workspace/appRegistry';
import {AF_BRAND_ID, HCO_BRAND_ID, retentionNotice} from '../constants';
import {afHcoWorkbenchRegistrations} from '../registration';
import AfHcoSortLaunchPanel from './AfHcoSortLaunchPanel';
import AfHcoSortTaskDetailPanel from './AfHcoSortTaskDetailPanel';
import {download} from './api';

afterEach(() => {cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks();});

const application = {application_id: 'p3-af-hco-sort', module_id: 'P3', name: '新品排序', active: true,
  actions: ['view', 'file.download', 'execute', 'file.upload'], revision: 1};
const entry = 'P3_CONFIG_WORKSPACE';
const plan = {brand_id: AF_BRAND_ID, application_id: application.application_id, listing_date: '2026-12-26',
  read_only: true, status: 'PREVIEW_READY', preview_sha256: 'a'.repeat(64),
  summary: {new_products: 1, groups: 1, changed_groups: 1, issues: 0},
  groups: [{category: '裙装', before_order: ['Z'], proposed_order: ['A001', 'Z'], changed: true,
    ordered_new_products: [{source_row: 2, code: 'A001', grade: 'MODEL'}]}]};
const file = {file_id: 'f', name: 'sort-preview.xlsx', size: 3, sha256: createHash('sha256').update('abc').digest('hex')};
const row = {...plan, employee_id: 'owner', task_id: 'task', execution_id: 'e', created_at: '2026-12-26',
  state: 'COMPLETED', result_file: file};
const context = {entry, application, employee: 'owner', isSuperadmin: false, brandId: AF_BRAND_ID,
  taskName: '排序', plannedTime: null, reminderTime: null, notify: false, sensitive: false, templateId: ''};

it('只在指定品牌、应用和入口加载排序工作台', () => {
  const scope = {brandId: AF_BRAND_ID, applicationId: application.application_id, moduleId: 'P3', entry};
  for (const brandId of [AF_BRAND_ID, HCO_BRAND_ID])
    expect(resolveLaunchRegistration({...scope, brandId}, afHcoWorkbenchRegistrations)?.id).toBe('af-hco-sort');
  for (const diff of [{brandId: 'unknown'}, {applicationId: 'invalid'}, {moduleId: 'P4'}, {entry: 'invalid'}])
    expect(resolveLaunchRegistration({...scope, ...diff}, afHcoWorkbenchRegistrations)).toBeNull();
  expect(resolveDetailRegistration(row, application, afHcoWorkbenchRegistrations)?.id).toBe('af-hco-sort');
});

function fill() {
  fireEvent.change(screen.getByLabelText('上架日期'), {target: {value: plan.listing_date}});
  fireEvent.click(screen.getByText('裙装'));
  fireEvent.change(screen.getByLabelText(/裙装新品/), {target: {value: '2\tA001'}});
  fireEvent.change(screen.getByLabelText(/裙装原顺序/), {target: {value: 'Z'}});
}

it('确认分级才预览，编辑后重新预览，归档中断后保留原单', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(plan)).mockResolvedValueOnce(Response.json(plan))
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json(row));
  vi.stubGlobal('fetch', fetcher);
  render(<AfHcoSortLaunchPanel {...context}/>);
  fill();
  fireEvent.click(screen.getByText('预览排序'));
  expect(screen.getByRole('alert').textContent).toContain('请确认图片级别');
  expect(fetcher).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText(/第 2 行 · A001/), {target: {value: 'MODEL'}});
  fireEvent.click(screen.getByText('预览排序'));
  await screen.findByText('A001 → Z');
  expect(fetcher.mock.calls[0][0]).toBe('/api/p3/v1/af-hco/sort/' + AF_BRAND_ID + '/preview');
  expect(JSON.parse(fetcher.mock.calls[0][1].body).groups[0]).toEqual({
    category: '裙装', new_products: plan.groups[0].ordered_new_products, snapshot: ['Z']});
  fireEvent.change(screen.getByLabelText(/裙装原顺序/), {target: {value: 'Z\n'}});
  expect(screen.queryByText('确认方案并归档')).toBeNull();
  fireEvent.click(screen.getByText('预览排序'));
  fireEvent.click(await screen.findByText('确认方案并归档'));
  fireEvent.click(await screen.findByText('继续原单归档'));
  await screen.findByText('下载排序表 XLSX');
  const first = fetcher.mock.calls[2][1], retry = fetcher.mock.calls[3][1];
  expect(first.headers.get('Idempotency-Key')).toBeTruthy();
  expect(first.headers.get('Idempotency-Key')).toBe(retry.headers.get('Idempotency-Key'));
  expect(first.body).toBe(retry.body);
  expect(JSON.parse(first.body).preview_sha256).toBe(plan.preview_sha256);
});

it('仅查看权限可预览，不能归档', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(plan)));
  render(<AfHcoSortLaunchPanel {...context} application={{...application, actions: ['view']}}/>);
  fill();
  fireEvent.change(screen.getByLabelText(/第 2 行 · A001/), {target: {value: 'MODEL'}});
  fireEvent.click(screen.getByText('预览排序'));
  await screen.findByText('A001 → Z');
  expect(screen.queryByText('确认方案并归档')).toBeNull();
});

it('保留期后只显示摘要', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({...row, retention_state: 'DETAIL_PRUNED'})));
  render(<AfHcoSortTaskDetailPanel row={row} application={application} brands={[]}/>);
  await screen.findByText(retentionNotice);
  expect(screen.getByText(/1 件新品/)).toBeTruthy();
  expect(screen.queryByText(/A001/)).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it('每次下载重新申请授权，校验大小和 SHA-256', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const fetcher = vi.fn(async (url: string, _init: RequestInit) => url.endsWith('/access-authorizations')
    ? Response.json({file_id: 'f', authorization_id: 'ticket'}) : new Response('bad'));
  vi.stubGlobal('fetch', fetcher);
  for (const size of [1, 3])
    await expect(download(AF_BRAND_ID, {...file, size}, new AbortController().signal)).rejects.toThrow('与归档不符');
  const key = (i: number) => new Headers(fetcher.mock.calls[i][1].headers).get('Idempotency-Key');
  expect(key(0)).toBeTruthy();
  expect(key(0)).not.toBe(key(2));
  expect(fetcher.mock.calls[1][0]).toContain('/api/core/v1/files/f/content?brand_id=' + AF_BRAND_ID);
});

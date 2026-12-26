import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {aapePromoRegistration, aapeWorkbenchRegistration} from '../registration';
import {sha256Hex} from '../api';
import {applicationId, expired, promoApi, type Preview, type Task} from './api';
import AapePromoLaunchPanel from './AapePromoLaunchPanel';
import {Comparison, PromoResult} from './AapePromoTaskDetailPanel';

const scope = {brand_id: 'demo', shop_id: '101', store_name: '测试商城', application_id: applicationId, read_only: true} as const;
const plan: Preview = {...scope, name: '冬季', kind: '普通券', preview_sha256: 'a'.repeat(64),
  rules: {门槛单位: '金额', 优惠方式: '减元'}, tiers: [{门槛: '100', 优惠值: '10'}],
  rows: [{source_row: 2, plu: '001', state: 'ADDED'}], removed: [{source_row: 3, plu: '003', state: 'REMOVED'}]};
const task: Task = {...scope, task_id: 'task', employee_id: 'owner', state: 'COMPLETED', preview: plan,
  preview_sha256: plan.preview_sha256, result: {kind: plan.kind, name: plan.name, count: 1, changed: 1, removed: 1}};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {status});
const api = promoApi('demo', new AbortController().signal);

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function open() {
  render(<AapePromoLaunchPanel employee="owner" isSuperadmin={false} brandId="demo" entry="P3_CONFIG_WORKSPACE"
    application={{application_id: applicationId, module_id: 'P3', actions: ['view', 'execute'], name: '促销', active: true, revision: 1}}
    taskName="" templateId="" notify={false} sensitive={false} plannedTime={null} reminderTime={null}/>);
}

function choose(name = '活动.xlsx') {
  fireEvent.change(screen.getByLabelText(/选择活动原表/), {target: {files: [new File(['file'], name)]}});
}

it('只匹配指定的 P3 工作台', () => {
  const scope = {moduleId: 'P3', applicationId, brandId: 'demo', entry: 'P3_CONFIG_WORKSPACE'};
  expect(aapePromoRegistration.matchEntry!(scope)).toBe(true);
  expect(aapePromoRegistration.matchEntry!({...scope, moduleId: 'P4'})).toBe(false);
  expect(aapePromoRegistration.matchEntry!({...scope, entry: 'PORTABLE_REVIEW'})).toBe(false);
  expect(aapeWorkbenchRegistration.matchEntry!(scope)).toBe(false);
});

it('换表后清空旧预览，列出阻断问题并禁止生成', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(json({items: []})).mockResolvedValueOnce(json(plan))
    .mockResolvedValueOnce(json({detail: {issues: ['第 2 行含公式', '第 4 行跨区']}}, 422));
  vi.stubGlobal('fetch', fetch);
  open();
  choose();
  expect(await screen.findByText('001')).toBeTruthy();
  expect(screen.getByText('移出')).toBeTruthy();
  choose('另一张.xlsx');
  expect(await screen.findByText('第 2 行含公式')).toBeTruthy();
  expect(screen.getByText('第 4 行跨区')).toBeTruthy();
  expect(screen.queryByText('001')).toBeNull();
  expect(screen.queryByText('确认预览并生成导入包')).toBeNull();
});

it('确认响应丢失只查询原单，不重发归档', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(json({items: []})).mockResolvedValueOnce(json(plan))
    .mockRejectedValueOnce(new Error('断开')).mockResolvedValueOnce(json({items: [task]})).mockResolvedValueOnce(json(task));
  vi.stubGlobal('fetch', fetch);
  open();
  choose();
  fireEvent.click(await screen.findByText('确认预览并生成导入包'));
  await waitFor(() => expect((screen.getByText('核对原单') as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByText('核对原单'));
  expect(await screen.findByText('下载导入包')).toBeTruthy();
  const options = fetch.mock.calls[2][1];
  expect(options.body.get('preview_sha256')).toBe(plan.preview_sha256);
  expect(fetch.mock.calls[3][0]).toContain('idempotency_key=' + options.headers.get('Idempotency-Key'));
  expect(fetch.mock.calls.filter(([path, request]) => path.includes('/tasks?') && request.method === 'POST')).toHaveLength(1);
});

it('展示专区及直降差异，过期任务只保留摘要', () => {
  const {rerender} = render(<Comparison plan={{...plan, kind: '折扣专区', tiers: undefined, rows: [
    {...plan.rows[0], zone: '七折', current_price: '120.00', target_price: '90.00', difference: '-30.00'},
  ], navigation: []}}/>);
  expect(screen.getByText('七折')).toBeTruthy();
  expect(screen.getByText('-30.00')).toBeTruthy();
  rerender(<PromoResult row={{...task, retention_state: 'DETAIL_PRUNED'}}/>);
  expect(screen.getByText(expired)).toBeTruthy();
  expect(screen.queryByText('下载导入包')).toBeNull();
  expect(screen.queryByText('001')).toBeNull();
});

it('每次重新授权下载并核对文件、大小、摘要和过期响应', async () => {
  const bytes = new Uint8Array([80, 75, 1, 2]);
  const bundle = {file_id: 'file', name: 'a.zip', size: 4, sha256: await sha256Hex(bytes.buffer)};
  const ticket = () => json({file_id: 'file', authorization_id: 'grant'});
  const fetch = vi.fn().mockResolvedValueOnce(ticket()).mockResolvedValueOnce(new Response(bytes))
    .mockResolvedValueOnce(ticket()).mockResolvedValueOnce(new Response(bytes))
    .mockResolvedValueOnce(ticket()).mockResolvedValueOnce(new Response(bytes.slice(0, 2)))
    .mockResolvedValueOnce(json({error: {code: 'FILE_RETENTION_EXPIRED'}}, 410));
  vi.stubGlobal('fetch', fetch);
  expect((await api.download({...task, bundle})).size).toBe(4);
  expect(fetch.mock.calls[0][0]).toContain('/files/file/access-authorizations');
  expect(fetch.mock.calls[1][0]).toContain('authorization_id=grant');
  await expect(api.download({...task, bundle: {...bundle, sha256: 'b'.repeat(64)}})).rejects.toThrow('完整性');
  expect(fetch.mock.calls[2][1].headers.get('Idempotency-Key')).not.toBe(fetch.mock.calls[0][1].headers.get('Idempotency-Key'));
  await expect(api.download({...task, bundle})).rejects.toThrow('完整性');
  await expect(api.download({...task, bundle})).rejects.toThrow(expired);
});

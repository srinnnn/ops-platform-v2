import React from 'react';
import {MemoryRouter} from 'react-router-dom';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {ApiError, coreAll, coreRequest} from '../api/core';
import {operationReceiptsEnabled} from '../api/operations';
import {MutationFeedback, OperationGuard} from './OperationGuard';
import GrantBatch from './GrantBatch';
import type {GrantTarget} from './grantPreflight';

vi.mock('../auth/AuthProvider.jsx', () => ({useAuth: () => ({user: {is_superadmin: true, employee_id: 'admin'}})}));
vi.mock('../api/core', async original => ({
  ...await original<typeof import('../api/core')>(), coreRequest: vi.fn(), coreAll: vi.fn(),
}));
vi.mock('../api/operations', async original => ({
  ...await original<typeof import('../api/operations')>(), operationReceiptsEnabled: vi.fn(),
  openOperations: async () => [], getOperation: async () => { throw new Error('offline'); },
}));
vi.mock('./grantPreflight', () => ({
  preflightGrants: async (rows: GrantTarget[]) => rows.map(row => ({
    ...row, status: 'eligible', reason: '可申请授权', moduleId: 'P4', revision: 7,
  })),
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  sessionStorage.clear();
});

async function submit(receipts: boolean, requests = 1) {
  vi.mocked(operationReceiptsEnabled).mockReturnValue(receipts);
  render(<MemoryRouter><OperationGuard><MutationFeedback/>
    <GrantBatch employees={[{employee_id: 'e', name: '员工甲'}]} brands={[{brand_id: 'b', name: '品牌甲'}]}
      apps={['甲','乙'].map((name, i) => ({application_id: 'app'+i, name: '应用'+name, actions: ['view']}))}/>
  </OperationGuard></MemoryRouter>);
  const form = screen.getByRole('group', {name: '批量授权'}) as HTMLFieldSetElement;
  await waitFor(() => expect(form.disabled).toBe(false));
  for (const name of ['员工甲','品牌甲','应用甲','应用乙']) fireEvent.click(screen.getByRole('checkbox', {name}));
  fireEvent.change(screen.getByLabelText(/^操作/), {target: {value: 'view'}});
  fireEvent.change(screen.getByLabelText('生效时间'), {target: {value: '2035-01-01T08:00'}});
  fireEvent.change(screen.getByLabelText('授权原因'), {target: {value: '合成核对'}});
  fireEvent.click(screen.getByText('核对授权范围'));
  fireEvent.click(await screen.findByText(receipts ? '确认首项授权' : '确认授权（2 项）'));
  await waitFor(() => expect(coreRequest).toHaveBeenCalledTimes(requests));
}

it.each([false, true])('只有明确未生效才提示冲突处理办法，切换对象清除明细，回执 %s', async receipts => {
  vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(409, 'REVISION_CONFLICT', '', 'NOT_APPLIED'));
  await submit(receipts);
  const row = await screen.findByRole('row', {name: /应用甲.*未生效.*冲突.*重新核对/});
  expect(screen.queryByText(/结果待确认/)).toBeNull();
  expect(screen.getByRole('row', {name: /应用乙.*可申请授权/})).toBeTruthy();
  expect(coreRequest).toHaveBeenCalledTimes(1);
  expect(coreAll).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('checkbox', {name: '应用甲'}));
  expect(row.isConnected).toBe(false);
  expect(screen.queryByRole('table')).toBeNull();
});

it.each([
  [403, 'PERMISSION_DENIED', /应用甲.*未生效.*员工.*品牌.*启用状态.*权限.*联系管理员/],
  [403, 'PARENT_MEMBERSHIP_REQUIRED', /应用甲.*未生效.*成员资格/],
  [403, 'BRAND_NOT_ENABLED', /应用甲.*未生效.*品牌.*开通/],
  [409, 'OPERATION_GATE_OCCUPIED', /应用甲.*未生效.*我的操作/],
  [409, 'OTHER_CONFLICT', /应用甲.*未生效.*核对授权范围/],
] as const)('按明确拒绝的原因给出下一步 %s %s', async (status, code, expected) => {
  vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(status, code, '', 'NOT_APPLIED'));
  await submit(true);
  expect(await screen.findByRole('row', {name:expected})).toBeTruthy();
  expect(coreRequest).toHaveBeenCalledTimes(1);
});

it.each([false, true])('回读已保存项后才显示成功，回执 %s', async receipts => {
  const saved = {grant_id:'g', employee_id:'e', brand_id:'b', revision:1, application_id:'app0', module_id:'P4',
    actions:['view'], status:'ACTIVE', starts_at:new Date('2035-01-01T08:00').toISOString(), expires_at:null};
  vi.mocked(coreRequest).mockResolvedValueOnce(saved)
    .mockRejectedValueOnce(new ApiError(409, 'REVISION_CONFLICT', '', 'NOT_APPLIED'));
  vi.mocked(coreAll).mockResolvedValueOnce([saved]);
  await submit(receipts, receipts ? 1 : 2);
  expect(await screen.findByRole('row', {name:/应用甲.*已保存并核对授权记录/})).toBeTruthy();
  expect(await screen.findByRole('row', {name:receipts ? /应用乙.*可申请授权/ : /应用乙.*未生效/})).toBeTruthy();
  expect(coreAll).toHaveBeenCalledTimes(1);
  expect(coreRequest).toHaveBeenCalledTimes(receipts ? 1 : 2);
});

it.each([false, true].flatMap(receipts => [
  {receipts, scenario: '断网', failure: new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN')},
  {receipts, scenario: '409 但结果未知', failure: new ApiError(409,'REVISION_CONFLICT','','UNKNOWN')},
  {receipts, scenario: '回读失败', failure: null},
]))('$scenario 时暂停且不写余项，回执 $receipts', async ({receipts, failure}) => {
  if (failure) vi.mocked(coreRequest).mockRejectedValueOnce(failure);
  else {
    vi.mocked(coreRequest).mockResolvedValueOnce({grant_id:'g', employee_id:'e', brand_id:'b', revision:1});
    vi.mocked(coreAll).mockRejectedValueOnce(new Error('offline'));
  }
  await submit(receipts);
  expect(await screen.findByRole('row', {name:/应用甲.*结果待确认/})).toBeTruthy();
  expect(screen.getByRole('row', {name:/应用乙.*可申请授权/})).toBeTruthy();
  expect(screen.queryByText(/未生效|已保存并核对授权记录/)).toBeNull();
  expect(coreRequest).toHaveBeenCalledTimes(1);
});

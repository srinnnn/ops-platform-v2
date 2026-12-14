import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import GrantBatch from './GrantBatch';
import type { GrantCheck, GrantTarget } from './grantPreflight';

const { run, preflight, coreAll } = vi.hoisted(() => ({
  run: vi.fn(), preflight: vi.fn(), coreAll: vi.fn(),
}));
vi.mock('./OperationGuard', () => ({
  useMutation: () => ({ busy: false, unknown: false, operation: null, notice: '', run }),
}));
vi.mock('./grantPreflight', () => ({ preflightGrants: preflight }));
vi.mock('../api/core', () => ({ coreAll }));
vi.mock('../api/operations', () => ({ operationReceiptsEnabled: () => false }));

const employees = ['甲', '乙'].map((name, i) => ({
  employee_id: 'employee-' + i, name: '员工' + name, status: 'ACTIVE', revision: 2,
}));
const brands = ['甲', '乙'].map((name, i) => ({
  brand_id: 'brand-' + i, name: '品牌' + name, status: 'ACTIVE', access_epoch: 1,
}));
const apps = [{ application_id: 'app', name: '合成应用', module_id: 'P4', active: true, actions: ['file.download'] }];
const target = { employeeId: 'employee-0', brandId: 'brand-0', appId: 'app', action: 'file.download' };
const starts = '2035-05-10T08:30';
const reason = '合成授权核对';

function result(row: GrantTarget, eligible: boolean): GrantCheck {
  return { ...row, revision: 7, moduleId: 'P4', status: eligible ? 'eligible' : 'ineligible',
    reason: eligible ? '可申请授权' : '品牌成员关系无效' };
}

beforeEach(() => {
  vi.resetAllMocks();
  preflight.mockImplementation(async (rows: GrantTarget[]) => rows.map(row =>
    result(row, row.employeeId === target.employeeId && row.brandId === target.brandId)));
  run.mockImplementation(async (_kind, _path, _method, _body, readback) => {
    const receipt = { grant_id: 'grant-1', employee_id: target.employeeId, brand_id: target.brandId, revision: 1 };
    coreAll.mockResolvedValue([{ ...receipt, module_id: 'P4', application_id: 'app', actions: [target.action],
      status: 'ACTIVE', role_id: null, starts_at: new Date(starts).toISOString(), expires_at: null }]);
    await readback(receipt);
  });
});
afterEach(cleanup);

function prepare(...names: string[]) {
  render(<GrantBatch employees={employees} brands={brands} apps={apps}/>);
  for (const name of [...names, '合成应用']) {
    fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(name) }));
  }
  fireEvent.change(screen.getByLabelText(/^操作/), { target: { value: target.action } });
  fireEvent.change(screen.getByLabelText(/生效时间/), { target: { value: starts } });
  fireEvent.change(screen.getByLabelText(/授权原因/), { target: { value: reason } });
  fireEvent.click(screen.getByRole('button', { name: '核对授权范围' }));
}

const confirmOne = () => screen.findByRole('button', { name: '确认授权（1 项）' });

it.each([
  { names: ['员工甲', '品牌甲', '品牌乙'], other: { ...target, brandId: 'brand-1' } },
  { names: ['员工甲', '员工乙', '品牌甲'], other: { ...target, employeeId: 'employee-1' } },
])('核对 $names 后只提交符合条件的项目并读回结果', async ({ names, other }) => {
  prepare(...names);
  expect(await screen.findByText(/品牌成员关系无效/)).toBeTruthy();
  expect(screen.getByText(/可申请授权/)).toBeTruthy();
  const blocked = names.includes('员工乙') ? '品牌乙' : '员工乙';
  expect((screen.getByRole('checkbox', { name: blocked }) as HTMLInputElement).disabled).toBe(true);
  expect(preflight.mock.calls[0][0]).toEqual([target, other]);
  expect(run).not.toHaveBeenCalled();
  preflight.mockResolvedValueOnce([{ ...result(target, true), revision: 8 }]);
  fireEvent.click(await confirmOne());
  await waitFor(() => expect(coreAll).toHaveBeenCalled());
  expect(preflight.mock.calls[1][0]).toEqual([result(target, true)]);
  expect(await screen.findByText('已保存并核对授权记录')).toBeTruthy();
  expect(preflight.mock.invocationCallOrder[1]).toBeLessThan(run.mock.invocationCallOrder[0]);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith('grants', '/employees/employee-0/grants', 'POST', expect.objectContaining({
    application_id: 'app', module_id: 'P4', brand_id: 'brand-0', actions: [target.action],
    expected_revision: 8, starts_at: new Date(starts).toISOString(), expires_at: null, role_id: null, reason,
  }), expect.any(Function));
  expect(coreAll.mock.calls[0][0]).toBe('/employees/employee-0/grants?brand_id=brand-0');
});

it('全部不符合条件时不发出授权请求', async () => {
  prepare('员工乙', '品牌甲');
  expect(await screen.findByText(/品牌成员关系无效/)).toBeTruthy();
  const confirm = screen.getByRole('button', { name: '确认授权（0 项）' });
  expect((confirm as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(confirm);
  expect(run).not.toHaveBeenCalled();
  expect(coreAll).not.toHaveBeenCalled();
});

it('确认前成员关系失效时展示最新原因并阻止写入', async () => {
  prepare('员工甲', '品牌甲');
  const confirm = await confirmOne();
  preflight.mockResolvedValueOnce([result(target, false)]);
  fireEvent.click(confirm);
  expect(await screen.findByText(/品牌成员关系无效/)).toBeTruthy();
  expect(preflight).toHaveBeenCalledTimes(2);
  expect(run).not.toHaveBeenCalled();
  expect(coreAll).not.toHaveBeenCalled();
});

it('回读结果不匹配时暂停其余提交，不将已发出的请求标作成功', async () => {
  preflight.mockImplementation(async (rows: GrantTarget[]) => rows.map(row => result(row, true)));
  coreAll.mockResolvedValueOnce([]);
  run.mockImplementationOnce(async (_kind, _path, _method, _body, readback) => {
    await readback({ grant_id: 'grant-1', revision: 1, employee_id: target.employeeId, brand_id: target.brandId })
      .catch(() => undefined); // OperationGuard 保留待核实状态并返回
  });
  prepare('员工甲', '品牌甲', '品牌乙');
  fireEvent.click(await screen.findByRole('button', { name: '确认授权（2 项）' }));
  expect(await screen.findByText(/结果待确认/)).toBeTruthy();
  expect(screen.queryByText('已保存并核对授权记录')).toBeNull();
  expect(coreAll).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledTimes(1);
  expect(preflight).toHaveBeenCalledTimes(2);
});

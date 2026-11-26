import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError, coreAll, coreList, coreRequest } from '../api/core';
import type { BrandMembership, ModuleMembership } from '../api/management';
import EmployeeMemberships from './EmployeeMemberships';

vi.mock('../api/core', async importOriginal => ({
  ...(await importOriginal<typeof import('../api/core')>()),
  coreAll: vi.fn(),
  coreList: vi.fn(),
  coreRequest: vi.fn(),
}));

const employee = { employee_id: 'employee-a', name: '合成员工甲' };
const brands = [
  { brand_id: 'brand-a', name: '合成品牌甲', status: 'ACTIVE', access_epoch: 3, revision: 1 },
  { brand_id: 'brand-b', name: '合成品牌乙', status: 'INACTIVE', access_epoch: 4, revision: 1 },
];
const parentPath = '/employees/employee-a/brand-memberships?brand_id=brand-a';
const modulesPath = '/employees/employee-a/brands/brand-a/module-memberships';
const membership: BrandMembership = {
  employee_id: 'employee-a',
  brand_id: 'brand-a',
  configured: true,
  active: true,
  brand_epoch: 3,
  current_brand_access_epoch: 3,
  effective: true,
  revision: 7,
};

function chooseBrand(brandId = 'brand-a') {
  fireEvent.change(screen.getByRole('combobox', { name: '成员关系所属品牌' }), { target: { value: brandId } });
}

function moduleRow(overrides: Partial<ModuleMembership> = {}): ModuleMembership {
  return { ...membership, module_id: 'P1', revision: 11, ...overrides };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.mocked(coreAll).mockResolvedValue(brands);
  vi.mocked(coreRequest).mockResolvedValue(membership);
  vi.mocked(coreList).mockResolvedValue({ items: [moduleRow()], next_cursor: null });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('reads both real membership routes only after brand selection and presents only returned rows', async () => {
  render(<EmployeeMemberships employee={employee} />);
  await screen.findByRole('option', { name: '合成品牌乙 · INACTIVE' });
  expect(coreAll).toHaveBeenCalledWith('/admin/brands', expect.any(AbortSignal));
  expect(coreRequest).not.toHaveBeenCalled();
  expect(coreList).not.toHaveBeenCalled();
  chooseBrand();
  const brand = await screen.findByRole('table', { name: '品牌成员关系' });
  const modules = await screen.findByRole('table', { name: '板块成员关系' });
  expect(coreRequest).toHaveBeenCalledWith(parentPath, { signal: expect.any(AbortSignal) });
  expect(coreList).toHaveBeenCalledWith(modulesPath, expect.any(AbortSignal));
  expect(within(brand).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['已配置', '是', '3', '3', '是', '7']);
  expect(within(modules).getAllByRole('rowheader').map(header => header.textContent)).toEqual(['P1']);
});

it('shows current and recorded epochs and explains an ineffective parent', async () => {
  vi.mocked(coreRequest).mockResolvedValue({ ...membership, brand_epoch: 2, effective: false });
  vi.mocked(coreList).mockResolvedValue({ items: [moduleRow({ effective: false })], next_cursor: null });
  render(<EmployeeMemberships employee={employee} />);
  await screen.findByRole('option', { name: '合成品牌甲 · ACTIVE' });
  chooseBrand();
  const brand = await screen.findByRole('table', { name: '品牌成员关系' });
  expect(within(brand).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['已配置', '是', '2', '3', '否', '7']);
  expect(screen.getByText(/上级品牌成员关系当前无效/)).toBeTruthy();
  expect(await screen.findByRole('rowheader', { name: 'P1' })).toBeTruthy();
});

it('distinguishes unconfigured brand membership from an empty successful module page', async () => {
  vi.mocked(coreRequest).mockResolvedValue({
    ...membership, configured: false, active: null, brand_epoch: null, revision: null, effective: false,
  });
  vi.mocked(coreList).mockResolvedValue({ items: [], next_cursor: null });
  render(<EmployeeMemberships employee={employee} />);
  await screen.findByRole('option', { name: '合成品牌甲 · ACTIVE' });
  chooseBrand();
  const brand = await screen.findByRole('table', { name: '品牌成员关系' });
  expect(within(brand).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['未配置', '—', '—', '3', '否', '—']);
  expect(await screen.findByText('当前没有板块成员关系记录。')).toBeTruthy();
  expect(screen.queryByRole('table', { name: '板块成员关系' })).toBeNull();
});

it('keeps module results visible after a failed brand-membership read', async () => {
  vi.mocked(coreRequest).mockRejectedValue(new ApiError(503, 'DEPENDENCY_UNAVAILABLE', 'synthetic-request-b1'));
  render(<EmployeeMemberships employee={employee} />);
  await screen.findByRole('option', { name: '合成品牌甲 · ACTIVE' });
  chooseBrand();
  expect((await screen.findByText(/品牌成员关系读取失败/)).textContent).toContain('synthetic-request-b1');
  expect(await screen.findByRole('rowheader', { name: 'P1' })).toBeTruthy();
  expect(screen.queryByText(/上级品牌成员关系当前无效/)).toBeNull();
  expect(screen.queryByRole('table', { name: '品牌成员关系' })).toBeNull();
});

it.each([401, 403])('hides both tables and pagination after access is denied (%s)', async status => {
  vi.mocked(coreList).mockResolvedValue({ items: [moduleRow()], next_cursor: 'next-token' });
  render(<EmployeeMemberships employee={employee} />);
  await screen.findByRole('option', { name: '合成品牌甲 · ACTIVE' });
  chooseBrand();
  expect(await screen.findByRole('table', { name: '品牌成员关系' })).toBeTruthy();
  expect(await screen.findByRole('table', { name: '板块成员关系' })).toBeTruthy();
  const failure = new ApiError(status, status === 401 ? 'UNAUTHENTICATED' : 'PERMISSION_DENIED');
  if (status === 401) {
    vi.mocked(coreList).mockRejectedValueOnce(failure);
    fireEvent.click(screen.getByRole('button', { name: '加载更多板块' }));
    await screen.findByText(/板块成员关系读取失败/);
  } else {
    vi.mocked(coreRequest).mockRejectedValueOnce(failure);
    fireEvent.click(screen.getByRole('button', { name: '重新读取品牌成员关系' }));
    await screen.findByText(/品牌成员关系读取失败/);
  }
  expect(screen.queryByRole('table', { name: '品牌成员关系' })).toBeNull();
  expect(screen.queryByRole('table', { name: '板块成员关系' })).toBeNull();
  expect(screen.queryByRole('button', { name: '加载更多板块' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新读取员工成员关系' }));
  expect(screen.queryByRole('table', { name: '板块成员关系' })).toBeNull();
  expect(await screen.findByRole('table', { name: '品牌成员关系' })).toBeTruthy();
  expect(await screen.findByRole('table', { name: '板块成员关系' })).toBeTruthy();
});

it('marks a supposedly effective child for verification when its parent is ineffective', async () => {
  vi.mocked(coreRequest).mockResolvedValueOnce({ ...membership, brand_epoch: 2, effective: false });
  render(<EmployeeMemberships employee={employee} />);
  await screen.findByRole('option', { name: '合成品牌甲 · ACTIVE' });
  chooseBrand();
  const modules = await screen.findByRole('table', { name: '板块成员关系' });
  expect(within(modules).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['已配置', '是', '3', '3', '待核对', '11']);
  expect(screen.getByText(/有效状态不一致/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重新核对成员关系' }));
  const refreshed = await screen.findByRole('table', { name: '板块成员关系' });
  expect(within(refreshed).queryByText('待核对')).toBeNull();
  expect(screen.queryByText(/有效状态不一致/)).toBeNull();
  expect(coreRequest).toHaveBeenCalledTimes(2);
  expect(coreList).toHaveBeenCalledTimes(2);
});

it('keeps brand membership visible when a module read fails and retries only that read', async () => {
  vi.mocked(coreList).mockRejectedValueOnce(new ApiError(503, 'DEPENDENCY_UNAVAILABLE'));
  render(<EmployeeMemberships employee={employee} />);
  await screen.findByRole('option', { name: '合成品牌甲 · ACTIVE' });
  chooseBrand();
  expect(await screen.findByText(/板块成员关系读取失败/)).toBeTruthy();
  expect(await screen.findByRole('table', { name: '品牌成员关系' })).toBeTruthy();
  expect(screen.queryByText('当前没有板块成员关系记录。')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新读取板块成员关系' }));
  expect(await screen.findByRole('rowheader', { name: 'P1' })).toBeTruthy();
  expect(coreRequest).toHaveBeenCalledTimes(1);
  expect(coreList).toHaveBeenCalledTimes(2);
});

it('distinguishes brand directory failure from a successful empty directory', async () => {
  vi.mocked(coreAll).mockRejectedValueOnce(new ApiError(503, 'DEPENDENCY_UNAVAILABLE')).mockResolvedValue([]);
  render(<EmployeeMemberships employee={employee} />);
  expect(await screen.findByText(/品牌列表读取失败/)).toBeTruthy();
  expect(screen.queryByText('当前没有可查询的品牌。')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新读取品牌列表' }));
  expect(await screen.findByText('当前没有可查询的品牌。')).toBeTruthy();
  expect(coreRequest).not.toHaveBeenCalled();
  expect(coreList).not.toHaveBeenCalled();
});

it('cancels both brand reads on switching and ignores late results from the old brand', async () => {
  const oldBrand = deferred<BrandMembership>();
  const oldModules = deferred<{ items: ModuleMembership[]; next_cursor: null }>();
  vi.mocked(coreRequest).mockReturnValueOnce(oldBrand.promise)
    .mockResolvedValue({ ...membership, brand_id: 'brand-b', effective: false });
  vi.mocked(coreList).mockReturnValueOnce(oldModules.promise)
    .mockResolvedValue({ items: [moduleRow({ brand_id: 'brand-b', module_id: 'P2', effective: false })], next_cursor: null });
  render(<EmployeeMemberships employee={employee} />);
  await screen.findByRole('option', { name: '合成品牌甲 · ACTIVE' });
  chooseBrand();
  expect(screen.getByText('正在读取品牌成员关系…')).toBeTruthy();
  chooseBrand('brand-b');
  expect(await screen.findByRole('rowheader', { name: 'P2' })).toBeTruthy();
  expect(vi.mocked(coreRequest).mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(vi.mocked(coreList).mock.calls[0][1]?.aborted).toBe(true);
  await act(async () => {
    oldBrand.resolve(membership);
    oldModules.resolve({ items: [moduleRow()], next_cursor: null });
  });
  expect(screen.queryByRole('rowheader', { name: 'P1' })).toBeNull();
  expect(screen.getByText(/上级品牌成员关系当前无效/)).toBeTruthy();
});

it('clears membership data and brand selection when the target employee changes', async () => {
  const view = render(<EmployeeMemberships employee={employee} />);
  await screen.findByRole('option', { name: '合成品牌甲 · ACTIVE' });
  chooseBrand();
  expect(await screen.findByRole('rowheader', { name: 'P1' })).toBeTruthy();
  view.rerender(<EmployeeMemberships employee={{ employee_id: 'employee-b', name: '合成员工乙' }} />);
  expect(screen.queryByRole('table', { name: '板块成员关系' })).toBeNull();
  expect(screen.queryByRole('table', { name: '品牌成员关系' })).toBeNull();
  expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('');
  expect(coreRequest).toHaveBeenCalledTimes(1);
});

it('appends the next page of server module records without refetching the parent', async () => {
  vi.mocked(coreList).mockResolvedValueOnce({ items: [moduleRow()], next_cursor: 'next-token' })
    .mockResolvedValueOnce({ items: [moduleRow({ module_id: 'P4' })], next_cursor: null });
  render(<EmployeeMemberships employee={employee} />);
  await screen.findByRole('option', { name: '合成品牌甲 · ACTIVE' });
  chooseBrand();
  fireEvent.click(await screen.findByRole('button', { name: '加载更多板块' }));
  expect(await screen.findByRole('rowheader', { name: 'P4' })).toBeTruthy();
  expect(screen.getByRole('rowheader', { name: 'P1' })).toBeTruthy();
  expect(coreList).toHaveBeenLastCalledWith(modulesPath + '?cursor=next-token', expect.any(AbortSignal));
  expect(coreRequest).toHaveBeenCalledTimes(1);
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { preflightGrants } from './grantPreflight';

const api = vi.hoisted(() => ({ coreAll: vi.fn(), coreList: vi.fn(), coreRequest: vi.fn() }));
vi.mock('../api/core', async importOriginal => ({ ...await importOriginal<typeof import('../api/core')>(), ...api }));

const target = { employeeId: 'e', brandId: 'b', appId: 'a', action: 'view' };
const member = {
  employee_id: 'e', brand_id: 'b', configured: true, active: true, effective: true,
  brand_epoch: 3, current_brand_access_epoch: 3, revision: 2,
};
const opening = {
  brand_id: 'b', application_id: 'a', module_id: 'P1', application_active: true,
  configured: true, enabled: true, revision: 2, brand_access_epoch: 3,
};
const paths = {
  '/employees': ['e', 'f'].map(employee_id => ({ employee_id, status: 'ACTIVE', revision: 7 })),
  '/admin/brands': [{ brand_id: 'b', status: 'ACTIVE', access_epoch: 3 }],
  '/applications': [{ application_id: 'a', module_id: 'P1', active: true, actions: ['view', 'edit'] }],
  '/roles': [],
  '/employees/e/grants?brand_id=b': [],
  '/employees/f/grants?brand_id=b': [],
};
const check = (targets = [target], signal = new AbortController().signal) => preflightGrants(targets, 1000, null, signal);

describe('批量授权只读预检', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.coreAll.mockImplementation(async (path: keyof typeof paths) => paths[path]);
    api.coreRequest.mockImplementation(async (path: string) => ({ ...member, employee_id: path.split('/')[2] }));
    api.coreList.mockImplementation(async (path: string) => {
      if (!path.includes('?cursor=next')) return { items: [], next_cursor: 'next' };
      const row = path.includes('application-openings') ? opening : { ...member, employee_id: path.split('/')[2], module_id: 'P1' };
      return { items: [row], next_cursor: null };
    });
  });

  it('按品牌和员工范围复用完整分页，保留输入顺序', async () => {
    const targets = [target, { ...target, employeeId: 'f' }, { ...target, action: 'edit' }];
    const results = await check(targets);
    expect(results).toMatchObject(targets.map(t => ({ ...t, status: 'eligible', revision: 7, moduleId: 'P1' })));
    expect(api.coreList).toHaveBeenCalledTimes(6);
    expect(api.coreRequest).toHaveBeenCalledTimes(2);
    expect(api.coreAll).toHaveBeenCalledTimes(6);
  });

  it('品牌资格缺失只标记待处理，不开通', async () => {
    api.coreRequest.mockResolvedValueOnce({ ...member, configured: false, active: null, brand_epoch: null, revision: null, effective: false });
    expect(await check()).toMatchObject([{ status: 'ineligible' }]);
    expect(api.coreRequest.mock.calls).toEqual([['/employees/e/brand-memberships?brand_id=b', { signal: expect.any(AbortSignal) }]]);
  });

  it('目录缺失不猜测身份，也不查询其成员关系', async () => {
    expect(await check([{ ...target, employeeId: 'missing' }])).toMatchObject([{ status: 'unknown', revision: null }]);
    expect(api.coreRequest).not.toHaveBeenCalled();
  });

  it('已有授权查询失败仅影响对应范围', async () => {
    api.coreAll.mockImplementation(async (path: keyof typeof paths) => {
      if (path === '/employees/e/grants?brand_id=b') throw new Error('unavailable');
      return paths[path];
    });
    expect(await check([target, { ...target, employeeId: 'f' }])).toMatchObject([{ status: 'unknown' }, { status: 'eligible' }]);
  });

  it('重叠授权缺少代次证明时不重复放行', async () => {
    api.coreAll.mockImplementation(async (path: keyof typeof paths) => path.includes('/grants?') ? [{
      employee_id: 'e', brand_id: 'b', application_id: 'a', module_id: 'P1', status: 'ACTIVE',
      actions: ['view'], role_id: null, starts_at: new Date(0).toISOString(), expires_at: null,
    }] : paths[path]);
    expect(await check()).toMatchObject([{ status: 'unknown' }]);
  });

  it('开启查询后取消，拒绝返回过期结果', async () => {
    const controller = new AbortController();
    api.coreRequest.mockImplementationOnce(async () => { controller.abort(); return member; });
    await expect(check([target], controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

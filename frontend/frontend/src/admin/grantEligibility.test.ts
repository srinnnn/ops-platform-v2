import { expect, it } from 'vitest';
import { existingGrantCoverage, grantEligibility, type GrantEligibilityInput, type GrantRow } from './grantEligibility';

const member = {
  employee_id: 'e', brand_id: 'b', configured: true, active: true, effective: true,
  current_brand_access_epoch: 3, brand_epoch: 3, revision: 2,
};
const moduleMember = { ...member, module_id: 'P4' as const };
const opening = {
  brand_id: 'b', application_id: 'app', module_id: 'P4' as const, application_active: true,
  configured: true, enabled: true, revision: 1, brand_access_epoch: 3,
};
const input: GrantEligibilityInput = {
  employee: { employee_id: 'e', status: 'ACTIVE', revision: 4 },
  brand: { brand_id: 'b', status: 'ACTIVE', access_epoch: 3 },
  application: { application_id: 'app', module_id: 'P4', active: true, actions: ['read', 'run'] },
  action: 'read', opening, brandMembership: member, moduleMembership: moduleMember, alreadyGranted: false,
};
const check = (change: Partial<GrantEligibilityInput>) => grantEligibility({ ...input, ...change });

it('全部前提核实后只提示可申请，已有授权单列', () => {
  expect(check({})).toEqual({ status: 'eligible', reason: '可申请授权' });
  expect(check({ alreadyGranted: true }).status).toBe('alreadyGranted');
});

it('缺资格逐项说明原因，品牌未开通时不要求先读取成员', () => {
  expect(check({ employee: { ...input.employee, status: 'INACTIVE' } }).reason).toContain('员工');
  expect(check({ brand: { ...input.brand, status: 'INACTIVE' } }).reason).toContain('品牌');
  expect(check({ application: { ...input.application, active: false } }).reason).toContain('应用已停用');
  expect(check({ action: 'write' }).status).toBe('ineligible');
  expect(check({ opening: { ...opening, configured: false, enabled: null, revision: null }, brandMembership: null }))
    .toEqual({ status: 'ineligible', reason: '品牌尚未开通此应用' });
  expect(check({ opening: { ...opening, enabled: false } }).status).toBe('ineligible');
  expect(check({ brandMembership: { ...member, effective: false, brand_epoch: 2 } }).reason).toBe('品牌成员资格未生效');
  expect(check({ moduleMembership: { ...moduleMember, effective: false, active: false } }).reason).toBe('板块成员资格未生效');
});

it('数据缺失、版本不一致、对象不匹配均不可申请', () => {
  const cases: Partial<GrantEligibilityInput>[] = [
    { opening: null }, { brandMembership: null }, { moduleMembership: null }, { alreadyGranted: null },
    { employee: { ...input.employee, revision: 0 } }, { brand: { ...input.brand, status: 'UNKNOWN' } },
    { opening: { ...opening, application_id: 'other' } }, { opening: { ...opening, brand_access_epoch: 4 } },
    { opening: { ...opening, application_active: false } }, { opening: { ...opening, revision: 0 } },
    { brandMembership: { ...member, employee_id: 'other' } }, { brandMembership: { ...member, brand_epoch: 2 } },
    { moduleMembership: { ...moduleMember, module_id: 'P1' } }, { moduleMembership: { ...moduleMember, revision: 0 } },
    { moduleMembership: { ...moduleMember, current_brand_access_epoch: 2 } },
  ];
  for (const change of cases) expect(check(change).status).toBe('unknown');
});

const row: GrantRow = {
  employee_id: 'e', brand_id: 'b', module_id: 'P4', application_id: 'app', status: 'ACTIVE',
  actions: ['read'], role_id: null, starts_at: '2026-01-01T00:00:00Z', expires_at: null,
};
const start = Date.parse('2026-02-01T00:00:00Z');
const end = Date.parse('2026-03-01T00:00:00Z');
const coverage = (change: Partial<GrantRow>) => existingGrantCoverage(input, [{ ...row, ...change }], start, end);

it('有效期相交的同操作记录缺少品牌代次，不能确认已授权或可重复申请', () => {
  expect(coverage({})).toBeNull();
  expect(coverage({ starts_at: '2026-02-10T00:00:00Z' })).toBeNull();
  expect(coverage({ starts_at: null })).toBeNull();
  expect(coverage({ actions: [''] })).toBeNull();
  expect(coverage({ expires_at: 'invalid' })).toBeNull();
  expect(coverage({ employee_id: 'other' })).toBeNull();
  expect(existingGrantCoverage(input, null, start)).toBeNull();
  expect(existingGrantCoverage(input, [], start, start)).toBeNull();
  expect(existingGrantCoverage(input, [{ ...row, actions: ['run'] }, row], start)).toBeNull();
});

it('撤销、不同应用、不同操作和不相交记录不会阻止申请', () => {
  expect(existingGrantCoverage(input, [], start)).toBe(false);
  expect(coverage({ status: 'REVOKED' })).toBe(false);
  expect(coverage({ application_id: 'other' })).toBe(false);
  expect(coverage({ actions: ['run'] })).toBe(false);
  expect(coverage({ expires_at: new Date(start).toISOString() })).toBe(false);
  expect(coverage({ starts_at: new Date(end).toISOString() })).toBe(false);
});

it('角色覆盖同一操作或角色未查明时保留待核实', () => {
  const grants = [{ ...row, actions: null, role_id: 'role' }];
  const role = { role_id: 'role', permissions: [{ application_id: 'app', module_id: 'P4' as const, action: 'read' }] };
  expect(existingGrantCoverage(input, grants, start)).toBeNull();
  expect(existingGrantCoverage(input, grants, start, null, [{ ...role, permissions: [] }, role])).toBeNull();
  expect(existingGrantCoverage(input, grants, start, null, [role])).toBeNull();
  expect(existingGrantCoverage({ ...input, action: 'run' }, grants, start, null, [role])).toBe(false);
});

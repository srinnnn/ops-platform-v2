import type { CoreEmployee } from '../api/core';
import { isModule, type BrandMembership, type ModuleId, type ModuleMembership, type Opening } from '../api/management';

export interface GrantEligibilityInput {
  employee: Pick<CoreEmployee, 'employee_id' | 'status' | 'revision'>;
  brand: { brand_id: string; status: string; access_epoch: number };
  application: { application_id: string; module_id: ModuleId; active: boolean; actions: readonly string[] };
  action: string;
  opening: Opening | null;
  brandMembership: BrandMembership | null;
  moduleMembership: ModuleMembership | null;
  alreadyGranted: boolean | null;
}

export interface GrantEligibility {
  status: 'eligible' | 'ineligible' | 'alreadyGranted' | 'unknown';
  reason: string;
}

const unknown = (reason: string): GrantEligibility => ({ status: 'unknown', reason });
const missing = (reason: string): GrantEligibility => ({ status: 'ineligible', reason });
const validVersion = (value: number | null) => value !== null && Number.isSafeInteger(value) && value > 0;

export function grantEligibility(input: GrantEligibilityInput): GrantEligibility {
  const { employee, brand, application: app, action, opening, brandMembership, moduleMembership, alreadyGranted } = input;
  if (!employee?.employee_id || !brand?.brand_id || !app?.application_id || !isModule(app.module_id)
      || !validVersion(employee.revision) || !validVersion(brand.access_epoch)) return unknown('员工、品牌或应用资料待核实');
  if (employee.status === 'INACTIVE') return missing('员工账号已停用');
  if (brand.status === 'INACTIVE' || brand.status === 'DISABLED') return missing('品牌已停用');
  if (employee.status !== 'ACTIVE' || brand.status !== 'ACTIVE') return unknown('员工或品牌状态待核实');
  if (app.active === false) return missing('应用已停用');
  if (app.active !== true || !action || !Array.isArray(app.actions)) return unknown('应用操作待核实');
  if (!app.actions.includes(action)) return missing('应用不支持此操作');
  if (!opening || opening.brand_id !== brand.brand_id || opening.application_id !== app.application_id
      || opening.module_id !== app.module_id || opening.brand_access_epoch !== brand.access_epoch
      || opening.application_active !== app.active) return unknown('品牌应用开通情况待核实');
  if (opening.configured === false || opening.enabled === false) return missing('品牌尚未开通此应用');
  if (opening.configured !== true || opening.enabled !== true || !validVersion(opening.revision)) return unknown('品牌应用开通情况待核实');

  for (const [label, row] of [['品牌', brandMembership], ['板块', moduleMembership]] as const) {
    if (!row || row.employee_id !== employee.employee_id || row.brand_id !== brand.brand_id
        || row.current_brand_access_epoch !== brand.access_epoch
        || (label === '板块' && row.module_id !== app.module_id)) return unknown(label + '成员资格待核实');
    if (row.configured === false) return missing('尚未加入该' + label);
    if (row.configured !== true || !validVersion(row.revision) || !validVersion(row.brand_epoch)
        || typeof row.active !== 'boolean' || typeof row.effective !== 'boolean'
        || (row.effective && (!row.active || row.brand_epoch !== brand.access_epoch))) return unknown(label + '成员资格待核实');
    if (!row.effective) return missing(label + '成员资格未生效');
  }
  if (alreadyGranted === true) return { status: 'alreadyGranted', reason: '已授予此操作' };
  if (alreadyGranted !== false) return unknown('已有授权待核实');
  return { status: 'eligible', reason: '可申请授权' };
}

interface GrantScope {
  application_id: string;
  module_id: ModuleId;
}

export interface GrantRow extends GrantScope {
  employee_id: string;
  brand_id: string;
  status: string;
  actions: readonly string[] | null;
  role_id: string | null;
  starts_at: string | null;
  expires_at: string | null;
}

export interface GrantRole {
  role_id: string;
  permissions: readonly (GrantScope & { action: string })[];
}

// 传入完整分页结果和拟授权区间 [开始, 结束)，时间为毫秒。列表不含授权代次，重叠记录不能证明已生效。
export function existingGrantCoverage(
  input: Pick<GrantEligibilityInput, 'employee' | 'brand' | 'application' | 'action'>,
  grants: readonly GrantRow[] | null,
  startsAt: number,
  expiresAt: number | null = null,
  roles: readonly GrantRole[] | null = null,
): false | null {
  if (!Array.isArray(grants) || !Number.isSafeInteger(startsAt)
      || (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= startsAt))) return null;
  const { employee, brand, application, action } = input;
  for (const row of grants) {
    if (!row || row.employee_id !== employee.employee_id || row.brand_id !== brand.brand_id) return null;
    if (row.status === 'REVOKED') continue;
    if (!row.application_id || row.status !== 'ACTIVE') return null;
    if (row.application_id !== application.application_id) continue;
    if (row.module_id !== application.module_id || !row.starts_at) return null;
    const start = Date.parse(row.starts_at);
    const end = row.expires_at === null ? Infinity : Date.parse(row.expires_at);
    if (!Number.isFinite(start) || !(end > start)) return null;
    if (end <= startsAt || (expiresAt !== null && start >= expiresAt)) continue;
    if (row.role_id === null) {
      if (!Array.isArray(row.actions) || !row.actions.length || row.actions.includes(action)
          || !row.actions.every((value: unknown) => typeof value === 'string' && value.length > 0)) return null;
    } else {
      if (!row.role_id || !Array.isArray(roles)) return null;
      const matches: GrantRole[] = roles.filter(item => item?.role_id === row.role_id);
      if (matches.length !== 1) return null;
      const role = matches[0];
      if (row.actions?.length || !role || !Array.isArray(role.permissions)) return null;
      if (role.permissions.some(p => !p?.application_id || !isModule(p.module_id) || !p.action)) return null;
      if (role.permissions.some(p => p.application_id === application.application_id
          && p.module_id === application.module_id && p.action === action)) return null;
    }
  }
  return false;
}

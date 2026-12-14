import { coreAll, type CorePage } from '../api/core';
import { isModule, readBrandMembership, readModuleMemberships, readOpenings, type ModuleId } from '../api/management';
import {
  existingGrantCoverage, grantEligibility, type GrantEligibility, type GrantEligibilityInput,
  type GrantRole, type GrantRow,
} from './grantEligibility';

export interface GrantTarget { employeeId: string; brandId: string; appId: string; action: string }
export type GrantCheck = GrantTarget & GrantEligibility & { revision: number | null; moduleId: ModuleId | null };

async function checked<T>(request: Promise<T>, signal: AbortSignal): Promise<T | null> {
  try {
    return await request;
  } catch {
    return null;
  } finally {
    signal.throwIfAborted();
  }
}

async function allPages<T>(read: (cursor: string | null) => Promise<CorePage<T>>, signal: AbortSignal) {
  const rows: T[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < 100; page++) {
    signal.throwIfAborted();
    const result: CorePage<T> = await read(cursor);
    rows.push(...result.items);
    cursor = result.next_cursor;
    if (cursor === null) return rows;
    if (seen.has(cursor)) break;
    seen.add(cursor);
  }
  throw new Error('列表分页未能核实');
}

function unique<T>(rows: T[] | null, matches: (row: T) => boolean) {
  const found = rows?.filter(row => row && matches(row));
  return found?.length === 1 ? found[0] : null;
}

export async function preflightGrants(
  targets: GrantTarget[], startsAt: number, expiresAt: number | null, signal: AbortSignal,
): Promise<GrantCheck[]> {
  signal.throwIfAborted();
  if (!targets.length) return [];
  const list = <T>(path: string) => checked(coreAll<T>(path, signal), signal);
  const [employees, brands, applications, roles] = await Promise.all([
    list<GrantEligibilityInput['employee']>('/employees'),
    list<GrantEligibilityInput['brand']>('/admin/brands'),
    list<GrantEligibilityInput['application']>('/applications'),
    list<GrantRole>('/roles'),
  ]);

  const openingsFor = (brand: string) => checked(allPages(cursor => readOpenings(brand, cursor, signal), signal), signal);
  const scopeFor = (employee: string, brand: string) => Promise.all([
    checked(readBrandMembership(employee, brand, signal), signal),
    checked(allPages(cursor => readModuleMemberships(employee, brand, cursor, signal), signal), signal),
    list<GrantRow>(`/employees/${encodeURIComponent(employee)}/grants?brand_id=${encodeURIComponent(brand)}`),
  ]);
  const openings = new Map<string, ReturnType<typeof openingsFor>>();
  const scopes = new Map<string, ReturnType<typeof scopeFor>>();
  const checks: GrantCheck[] = [];
  for (const target of targets) {
    signal.throwIfAborted();
    const { employeeId, brandId, appId, action } = target;
    const employee = unique(employees, row => row.employee_id === employeeId);
    const brand = unique(brands, row => row.brand_id === brandId);
    const application = unique(applications, row => row.application_id === appId);
    if (!employee || !brand || !application || !isModule(application.module_id)) {
      checks.push({ ...target, status: 'unknown', reason: '员工、品牌或应用资料待核实', revision: null, moduleId: null });
      continue;
    }
    const key = JSON.stringify([employeeId, brandId]);
    if (!openings.has(brandId)) openings.set(brandId, openingsFor(brandId));
    if (!scopes.has(key)) scopes.set(key, scopeFor(employeeId, brandId));
    const [available, [brandMembership, modules, grants]] = await Promise.all([openings.get(brandId)!, scopes.get(key)!]);
    signal.throwIfAborted();
    const moduleId = application.module_id;
    const input = { employee, brand, application, action };
    const result = grantEligibility({
      ...input, brandMembership,
      opening: unique(available, row => row.application_id === appId),
      moduleMembership: unique(modules, row => row.module_id === moduleId),
      alreadyGranted: existingGrantCoverage(input, grants, startsAt, expiresAt, roles),
    });
    checks.push({ ...target, ...result, revision: employee.revision ?? null, moduleId });
  }
  return checks;
}

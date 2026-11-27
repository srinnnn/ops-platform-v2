import { ApiError, coreList, coreRequest, type CorePage } from './core';

export type ModuleId = 'P1' | 'P2' | 'P3' | 'P4';

export interface Opening {
  brand_id: string;
  application_id: string;
  module_id: ModuleId;
  application_active: boolean;
  configured: boolean;
  enabled: boolean | null;
  revision: number | null;
  brand_access_epoch: number;
}

export interface BrandMembership {
  employee_id: string;
  brand_id: string;
  configured: boolean;
  active: boolean | null;
  brand_epoch: number | null;
  current_brand_access_epoch: number;
  effective: boolean;
  revision: number | null;
}

export interface ModuleMembership extends BrandMembership { module_id: ModuleId }

export const isModule = (value: unknown): value is ModuleId => ['P1', 'P2', 'P3', 'P4'].some(id => id === value);
const isEpoch = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isRevision = (value: unknown): value is number => isEpoch(value) && value > 0;
const isId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);

function membershipMatches(value: unknown, employeeId: string, brandId: string): value is BrandMembership {
  const row = value as Partial<BrandMembership> | null;
  if (!row || row.employee_id !== employeeId || row.brand_id !== brandId || !isEpoch(row.current_brand_access_epoch)) return false;
  if (row.configured === false) return row.active === null && row.brand_epoch === null && row.revision === null && row.effective === false;
  return row.configured === true && typeof row.active === 'boolean' && isEpoch(row.brand_epoch) && isRevision(row.revision)
    && typeof row.effective === 'boolean' && (!row.effective || (row.active && row.brand_epoch === row.current_brand_access_epoch));
}

function openingMatches(value: unknown, brandId: string): value is Opening {
  const row = value as Partial<Opening> | null;
  if (!row || row.brand_id !== brandId || !isId(row.application_id) || !isModule(row.module_id)
      || typeof row.application_active !== 'boolean' || !isEpoch(row.brand_access_epoch)) return false;
  if (row.configured === false) return row.enabled === null && row.revision === null;
  return row.configured === true && typeof row.enabled === 'boolean' && isRevision(row.revision);
}

async function scopedPage<T>(path: string, cursor: string | null, signal: AbortSignal, matches: (value: unknown) => value is T): Promise<CorePage<T>> {
  const query = cursor === null ? '' : `${path.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}`;
  const page = await coreList<unknown>(path + query, signal);
  if (!page.items.every(matches) || (page.next_cursor !== null && (!page.next_cursor || page.next_cursor === cursor))) {
    throw new ApiError(200, 'INVALID_RESPONSE');
  }
  return { items: page.items, next_cursor: page.next_cursor };
}

export function readOpenings(brandId: string, cursor: string | null, signal: AbortSignal): Promise<CorePage<Opening>> {
  return scopedPage(`/brands/${encodeURIComponent(brandId)}/application-openings`, cursor, signal,
    (value): value is Opening => openingMatches(value, brandId));
}

export async function readBrandMembership(employeeId: string, brandId: string, signal: AbortSignal): Promise<BrandMembership> {
  const query = new URLSearchParams({ brand_id: brandId });
  const value = await coreRequest<unknown>(`/employees/${encodeURIComponent(employeeId)}/brand-memberships?${query}`, { signal });
  if (!membershipMatches(value, employeeId, brandId)) throw new ApiError(200, 'INVALID_RESPONSE');
  return value;
}

export function readModuleMemberships(employeeId: string, brandId: string, cursor: string | null, signal: AbortSignal): Promise<CorePage<ModuleMembership>> {
  return scopedPage(`/employees/${encodeURIComponent(employeeId)}/brands/${encodeURIComponent(brandId)}/module-memberships`, cursor, signal,
    (value): value is ModuleMembership => membershipMatches(value, employeeId, brandId) && isModule((value as Partial<ModuleMembership>).module_id));
}

export function membershipPath(employeeId: string, brandId: string, moduleId?: ModuleId) {
  const path = `/employees/${encodeURIComponent(employeeId)}/brands/${encodeURIComponent(brandId)}`;
  return moduleId ? `${path}/modules/${moduleId}` : path;
}

export async function verifyMembership(employeeId: string, brandId: string, moduleId: ModuleId | undefined, epoch: number, revision: number) {
  const signal = new AbortController().signal;
  const row = moduleId
    ? (await scopedPage(`${membershipPath(employeeId, brandId)}/module-memberships?module_id=${moduleId}`, null, signal,
      (value): value is ModuleMembership => membershipMatches(value, employeeId, brandId)
        && (value as Partial<ModuleMembership>).module_id === moduleId)).items[0]
    : await readBrandMembership(employeeId, brandId, signal);
  if (!row?.effective || row.brand_epoch !== epoch || (row.revision ?? 0) < revision) {
    throw new ApiError(200, 'MEMBERSHIP_READBACK_MISMATCH');
  }
}

export function membershipWriteTarget(path: string, body: unknown, result: Record<string, unknown>) {
  if (!result) return;
  const { employee_id, brand_id, module_id, brand_epoch, revision, active } = result;
  const intended = body as { active?: boolean; expected_revision?: number; expected_brand_epoch?: number } | undefined;
  if (!isId(employee_id) || !isId(brand_id) || (module_id !== undefined && !isModule(module_id))
    || !isRevision(brand_epoch) || !isRevision(revision) || active !== true || intended?.active !== true
    || intended.expected_brand_epoch !== brand_epoch || intended.expected_revision !== revision - 1
    || membershipPath(employee_id, brand_id, module_id) !== path) return;
  return { id: employee_id, brandId: brand_id, moduleId: module_id, epoch: brand_epoch, version: revision };
}

import { coreAll, coreRequest } from '../api/core';
import { readBrandMembership } from '../api/management';
import type { Application, Permissions } from './catalog';

export class ScopeMismatch extends Error {}

export function allowedActions(app: Application, permission: Permissions | null) {
  if (!Array.isArray(app.actions)) return [];
  return permission?.permissions
    .filter(grant => grant.module_id === app.module_id && grant.application_id === app.application_id && app.actions.includes(grant.action))
    .map(grant => grant.action) ?? [];
}

export async function readBrandAccess(employeeId: string, brandId: string, isAdmin: boolean, signal: AbortSignal) {
  const query = new URLSearchParams({ brand_id: brandId });
  const [apps, permission, membership] = await Promise.all([
    coreAll<Application>(`/applications?${query}`, signal),
    coreRequest<Permissions>(`/me/permissions?${query}`, { signal }),
    isAdmin ? readBrandMembership(employeeId, brandId, signal) : null,
  ]);
  if (permission?.brand_id !== brandId || permission.employee_id !== employeeId || !Array.isArray(permission.permissions)) {
    throw new ScopeMismatch('授权响应与当前员工或品牌不一致，已拒绝显示。');
  }
  return { apps, permission, membershipEffective: !isAdmin || membership?.effective === true };
}

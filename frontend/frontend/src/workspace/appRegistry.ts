import type React from 'react';
import type {DispatchRow} from '../api/platformTasks';
import type {Application, Brand} from './catalog';
import type {RecipientChoice} from './TaskNotificationFields';

export interface WorkbenchEntryScope {
  readonly brandId: string;
  readonly moduleId: string;
  readonly applicationId: string;
  readonly entry: string;
}

export interface WorkbenchLaunchContext {
  readonly employee: string;
  readonly isSuperadmin: boolean;
  readonly brandId: string;
  readonly brand?: Brand;
  readonly application: Application;
  readonly entry: string;
  readonly taskName: string;
  readonly plannedTime: string | null;
  readonly reminderTime: string | null;
  readonly notify: boolean;
  readonly recipient?: RecipientChoice;
  readonly templateId: string;
  readonly sensitive: boolean;
  readonly accessSnapshot?: object;
  readonly onClose?: () => void;
}

export interface WorkbenchDetailContext {
  readonly row: DispatchRow;
  readonly brand?: Brand;
  readonly application: Application;
  readonly brands: Brand[];
}

export interface WorkbenchAppRegistration {
  readonly id: string;
  matchEntry?(scope: WorkbenchEntryScope): boolean;
  matchTask?(row: DispatchRow, application: Application): boolean;
  readonly LaunchPanel?: React.ComponentType<WorkbenchLaunchContext>;
  readonly TaskDetailPanel?: React.ComponentType<WorkbenchDetailContext>;
}

export const defaultWorkbenchRegistrations: readonly WorkbenchAppRegistration[] = Object.freeze([]);

function resolveUnique(
  registrations: readonly WorkbenchAppRegistration[],
  matches: (registration: WorkbenchAppRegistration) => boolean,
): WorkbenchAppRegistration | null {
  const ids = new Set<string>();
  let match: WorkbenchAppRegistration | null = null;
  for (const registration of registrations) {
    const id = registration.id.trim();
    if (!id || ids.has(id)) throw new Error('工作台应用注册标识为空或重复');
    ids.add(id);
    if (!matches(registration)) continue;
    if (match) throw new Error('多个工作台应用同时匹配');
    match = registration;
  }
  return match;
}

export function resolveLaunchRegistration(
  scope: WorkbenchEntryScope,
  registrations: readonly WorkbenchAppRegistration[] = defaultWorkbenchRegistrations,
): WorkbenchAppRegistration | null {
  return resolveUnique(registrations, item => Boolean(item.LaunchPanel) && item.matchEntry?.(scope) === true);
}

export function resolveDetailRegistration(
  row: DispatchRow,
  application: Application,
  registrations: readonly WorkbenchAppRegistration[] = defaultWorkbenchRegistrations,
): WorkbenchAppRegistration | null {
  return resolveUnique(registrations, item => Boolean(item.TaskDetailPanel) && item.matchTask?.(row, application) === true);
}

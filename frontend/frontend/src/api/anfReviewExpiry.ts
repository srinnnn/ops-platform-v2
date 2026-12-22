import {assertAnfScope, type AnfScope} from './anfReview';
import {coreRequest, type CoreEmployee} from './core';
import type {DispatchRow} from './platformTasks';

const validId = (value: string) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);

export async function anfDispatchState(scope: AnfScope, taskId: string, executionId: string, signal: AbortSignal): Promise<'QUEUED'|'EXPIRED'|'UNKNOWN'> {
  if (signal.aborted || !validId(taskId) || !validId(executionId)) return 'UNKNOWN';
  try {
    assertAnfScope(scope);
    const {employee_id, brand_id, application_id} = scope;
    const detail = await coreRequest<DispatchRow & {module_id: string}>(
      '/me/platform-tasks/' + encodeURIComponent(executionId), {signal});
    if (signal.aborted || (detail?.state !== 'EXPIRED' && detail?.state !== 'QUEUED') || detail.module_id !== 'P4' ||
        detail.brand_id !== brand_id || detail.application_id !== application_id ||
        ('employee_id' in detail && detail.employee_id !== employee_id) ||
        detail.task_id !== taskId || detail.execution_id !== executionId) return 'UNKNOWN';

    // Core 只返回本人执行，详情不带员工编号。核对当前登录人和原提交记录的归属。
    const owner = await coreRequest<CoreEmployee>('/me', {signal});
    return !signal.aborted && owner?.status === 'ACTIVE' && owner.employee_id === employee_id ? detail.state : 'UNKNOWN';
  } catch {
    return 'UNKNOWN';
  }
}

export async function expiredAnfExecution(scope: AnfScope, taskId: string, executionId: string, signal: AbortSignal) {
  return await anfDispatchState(scope, taskId, executionId, signal)==='EXPIRED';
}

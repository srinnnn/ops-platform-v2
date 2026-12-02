import { ApiError } from './core';
import { bioreBrand } from './p4';

export type DayRun = {
  job_id: string;
  report_date: string;
  state: string;
  created_at: string;
};

function readRow(value: unknown): DayRun {
  if (!value || typeof value !== 'object') throw new ApiError(200, 'INVALID_RESPONSE');
  const { job_id, report_date, state, created_at } = value as Partial<DayRun>;
  if (typeof job_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(job_id) ||
      typeof report_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(report_date) ||
      !Number.isFinite(Date.parse(report_date)) || new Date(report_date).toISOString().slice(0, 10) !== report_date ||
      typeof state !== 'string' || !state.trim() ||
      typeof created_at !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(created_at) || !Number.isFinite(Date.parse(created_at))) {
    throw new ApiError(200, 'INVALID_RESPONSE');
  }
  return { job_id, report_date, state, created_at };
}

export async function readDailyRuns(path: string, signal: AbortSignal): Promise<DayRun[]> {
  if (path !== '/p1/' + bioreBrand + '/p1-biore-daily-report/') throw new Error('无效的碧柔日报入口。');
  const response = await fetch(path + 'api/runs', { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
  if (!response.ok) {
    if (response.status === 401 && !signal.aborted) window.dispatchEvent(new CustomEvent('portal-auth-expired'));
    const code = response.status === 401 ? 'UNAUTHENTICATED' : response.status === 403 ? 'PERMISSION_DENIED' : 'DEPENDENCY_UNAVAILABLE';
    throw new ApiError(response.status, code);
  }
  const records: unknown = await response.json();
  if (!Array.isArray(records)) throw new ApiError(200, 'INVALID_RESPONSE');
  return records.map(readRow);
}

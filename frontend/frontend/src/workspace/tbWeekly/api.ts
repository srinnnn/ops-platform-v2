import {ApiError} from '../../api/core';
import {csrfValue, isMaintenanceResponse} from '../../api/http.js';

export type Kind = 'uv' | 'paid';
export type Scope = {brand: string; employee: string};
export type Run = {
  brand_id: string; employee_id: string; task_id: string;
  start: string; end: string; state: 'COLLECTING' | 'READY' | 'COMPLETED';
  received: Kind[]; counts: Partial<Record<Kind, number>>;
  rule_version: number; created_at: string; project: string;
};
type History = {brand_id: string; employee_id: string; latest_start: string; items: Run[]};
export const kinds: Kind[] = ['uv', 'paid'];
export const firstSunday = '1900-01-07';
export const time = (value: string) => new Date(value).toLocaleString('zh-CN', {timeZone:'Asia/Shanghai'});

export function weekEnd(start: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || start < firstSunday) return '';
  const date = new Date(start + 'T00:00:00Z');
  if (date.getUTCDay() !== 0 || date.toISOString().slice(0, 10) !== start) return '';
  date.setUTCDate(date.getUTCDate() + 6);
  return date.toISOString().slice(0, 10);
}

export function valid(condition: unknown): asserts condition {
  if (!condition) throw new ApiError(200, 'INVALID_RESPONSE');
}

export function checkRun(run: Run, scope: Scope, expected: Partial<Run> = {}): Run {
  valid(run?.brand_id === scope.brand && run.employee_id === scope.employee &&
    typeof run.task_id === 'string' && /^[\w-]{1,128}$/.test(run.task_id) &&
    !!weekEnd(run.start) && weekEnd(run.start) === run.end &&
    ['COLLECTING','READY','COMPLETED'].includes(run.state) &&
    run.project === 'ToryBurch线上精品店' &&
    typeof run.created_at === 'string' && Number.isFinite(Date.parse(run.created_at)) &&
    Number.isSafeInteger(run.rule_version) && run.rule_version > 0 &&
    Array.isArray(run.received) && new Set(run.received).size === run.received.length &&
    run.received.every(item => kinds.includes(item)) &&
    run.counts && typeof run.counts === 'object' && !Array.isArray(run.counts) &&
    Object.entries(run.counts).every(([key, n]) => kinds.some(k => k === key) && Number.isSafeInteger(n) && n >= 0));
  for (const key of ['task_id','start','project','rule_version'] as const) {
    valid(expected[key] === undefined || expected[key] === run[key]);
  }
  return run;
}

export function completed(run: Run) {
  return run.state === 'COMPLETED' && kinds.every(k => run.received.includes(k) && Number(run.counts[k]) > 0);
}

export function denied(error: unknown) {
  return error instanceof ApiError && [401, 403].includes(error.status);
}

async function response(brand: string, path: string, signal: AbortSignal, body?: unknown, key?: string) {
  valid(/^[\w-]+$/.test(brand) && !path.includes('..') && !path.includes('\\'));
  const headers = new Headers();
  if (body !== undefined) {
    headers.set('Content-Type', 'application/json');
    const csrf = csrfValue();
    if (csrf) headers.set('X-CSRF-Token', csrf);
    if (key) headers.set('Idempotency-Key', key);
  }
  const result = await fetch('/p1/' + brand + '/p1-tb-channel-weekly/api/weekly' + path, {
    method: body === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(9000)]),
    credentials: 'same-origin', cache: 'no-store', redirect: 'error',
  });
  signal.throwIfAborted();
  if (result.status === 401) window.dispatchEvent(new CustomEvent('portal-auth-expired'));
  if (result.status === 503 && isMaintenanceResponse(result, await result.json().catch(() => null)) && !signal.aborted) {
    window.dispatchEvent(new CustomEvent('portal-maintenance'));
  }
  if (!result.ok || result.status === 202) throw new ApiError(result.status, 'WEEKLY_UNCONFIRMED');
  return result;
}

export async function request<T>(brand: string, path: string, signal: AbortSignal, body?: unknown, key?: string): Promise<T> {
  const data = await (await response(brand, path, signal, body, key)).json();
  signal.throwIfAborted();
  return data;
}

export async function history(scope: Scope, signal: AbortSignal, key?: string) {
  const data = await request<History>(scope.brand, key ? '?key=' + encodeURIComponent(key) : '', signal);
  valid(data?.brand_id === scope.brand && data.employee_id === scope.employee &&
    weekEnd(data.latest_start) && Array.isArray(data.items) &&
    data.items.every(run => checkRun(run, scope).start <= data.latest_start) &&
    new Set(data.items.map(run => run.task_id)).size === data.items.length);
  return data;
}

export async function readRun(scope: Scope, run: Run, signal: AbortSignal) {
  return checkRun(await request<Run>(scope.brand, '/' + run.task_id, signal), scope, run);
}

export async function download(run: Run, kind: Kind, signal: AbortSignal) {
  const path = '/' + run.task_id + '/files/' + kind;
  const {authorization_id: id} = await request<{authorization_id: string}>(run.brand_id, path + '/access', signal, {});
  valid(typeof id === 'string' && /^[\w.-]{1,192}$/.test(id));
  const file = await response(run.brand_id, path + '?' + new URLSearchParams({authorization_id: id}), signal);
  const bytes = await file.arrayBuffer();
  // An expired session can return a login page instead of an Excel workbook.
  const signature = new Uint8Array(bytes);
  signal.throwIfAborted();
  valid(signature[0] === 80 && signature[1] === 75 && signature[2] === 3 && signature[3] === 4);
  const blob = new Blob([bytes], {type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'TB-' + run.start + '-' + kind.toUpperCase() + '.xlsx';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

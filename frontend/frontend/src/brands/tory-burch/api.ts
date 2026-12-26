import {csrfValue} from '../../api/http.js';

const base = '/api/p1/v1/tory-burch/weekly';
const contract = 'tory-burch-weekly-v2';
export const kinds = ['uv', 'paid'] as const;
export type Kind = typeof kinds[number];
export const labels = {uv: '二级渠道明细', paid: '引流渠道明细'};
type Archive = {name: string; sha256: string; size: number};
export type Week = {week_start: string; week_end: string};
export type Task = Week & {
  brand_id: string; employee_id: string; application_id: string; execution_contract: string;
  task_id: string; state: 'PREPARED' | 'COMPLETED'; retention_state?: 'DETAIL_PRUNED';
  files?: Record<Kind, Archive>; counts?: Record<Kind, number>; can_resume?: boolean; in_progress?: boolean;
};
export type Page = {items: Task[]; next_cursor: string | null};
export class WeeklyError extends Error {}
export class InvalidInput extends WeeklyError {}
export const unknown = '暂时无法确认结果，请核对原单，勿重复提交。';
export const expired = '明细和文件已过 180 天保留期，仍可查看周报摘要。';

export function weekOf(day: string): Week {
  const start = new Date(day);
  start.setUTCDate(start.getUTCDate() - start.getUTCDay());
  const week_start = start.toISOString().slice(0, 10);
  start.setUTCDate(start.getUTCDate() + 6);
  return {week_start, week_end: start.toISOString().slice(0, 10)};
}

export function latestWeek() {
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  return weekOf(new Date(Date.parse(today) - 7 * 86400000).toISOString());
}

function path(id: string) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new WeeklyError('任务编号无效，请核对原单。');
  return '/tasks/' + id;
}

async function request(route: string, signal: AbortSignal, body?: object, key?: string) {
  const headers = new Headers();
  const form = body instanceof FormData;
  if (body) {
    headers.set('X-CSRF-Token', csrfValue());
    if (!form) headers.set('Content-Type', 'application/json');
    if (key) headers.set('Idempotency-Key', key);
  }
  const response = await fetch(base + route, {method: body ? 'POST' : 'GET', headers, signal,
    body: form ? body : JSON.stringify(body), mode: 'same-origin', credentials: 'same-origin',
    cache: 'no-store', redirect: 'error'});
  if ([200, 201].includes(response.status)) return response;
  const code = (await response.json().catch(() => null))?.detail;
  if (response.status === 410 && code === 'FILE_RETENTION_EXPIRED') throw new WeeklyError(expired);
  if ([401, 403].includes(response.status)) throw new WeeklyError('请重新登录并核对周报和文件权限。');
  if (response.status === 413 && code === 'WEEKLY_FILE_TOO_LARGE')
    throw new InvalidInput('明细或生成的文件超过 10 MiB，请核对是否仅包含一周。');
  if (response.status === 422 && code === 'INVALID_WEEK') throw new InvalidInput('请选择已结束的一周。');
  if (response.status === 422 && code === 'INVALID_WEEKLY_DETAILS')
    throw new InvalidInput('请核对两表顺序、表头及七天日期，移除公式和重复行后再提交。');
  if (code === 'WEEKLY_INPUT_CHANGED') throw new WeeklyError('该单已收到明细，请使用首次提交的两份原文件续办。');
  throw new WeeklyError(unknown);
}

export function weeklyApi(brand: string, employee: string, signal: AbortSignal) {
  function scope(data: Task) {
    if (!brand || !employee || data?.brand_id !== brand || data.application_id !== 'p1-tb-channel-weekly' ||
        data.execution_contract !== contract) throw new WeeklyError('周报与当前品牌不符，请核对品牌及应用配置。');
  }
  function validate(row: Task, id?: string, week?: Week) {
    scope(row);
    path(row.task_id);
    if (row.employee_id !== employee || (id && row.task_id !== id) ||
        !['PREPARED', 'COMPLETED'].includes(row.state) ||
        (week && (row.week_start !== week.week_start || row.week_end !== week.week_end)) ||
        weekOf(row.week_start).week_start !== row.week_start || weekOf(row.week_start).week_end !== row.week_end)
      throw new WeeklyError(unknown);
    return row;
  }
  return {
    async config() { scope(await (await request('/config', signal)).json()); },
    async list(cursor = '0', key?: string): Promise<Page> {
      const params = new URLSearchParams({cursor});
      if (key) params.set('idempotency_key', key);
      const page: Page = await (await request('/tasks?' + params, signal)).json();
      if (!Array.isArray(page.items) || (page.next_cursor !== null && !/^\d+$/.test(page.next_cursor)))
        throw new WeeklyError(unknown);
      page.items.forEach(row => validate(row));
      return page;
    },
    async get(id: string) { return validate(await (await request(path(id), signal)).json(), id); },
    async create(week: Week, key: string) {
      return validate(await (await request('/tasks', signal, week, key)).json(), undefined, week);
    },
    async submit(task: Task, data: object) {
      const result = await request(path(task.task_id) + '/submit', signal, data);
      const row = validate(await result.json(), task.task_id, task);
      if (row.state !== 'COMPLETED') throw new WeeklyError(unknown);
      return row;
    },
    async download(task: Task, kind: Kind) {
      const meta = task.files?.[kind];
      const response = await request(path(task.task_id) + '/files/' + kind, signal);
      const bytes = await response.arrayBuffer();
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      if (!meta || !bytes.byteLength || bytes.byteLength !== meta.size ||
          Array.from(hash, b => b.toString(16).padStart(2, '0')).join('') !== meta.sha256)
        throw new WeeklyError('文件校验未通过，请联系管理员核对原单归档。');
      if (signal.aborted) return;
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([bytes]));
      link.download = meta.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    },
  };
}

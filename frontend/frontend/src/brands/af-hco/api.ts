import {apiFetch, csrfValue} from '../../api/http.js';
import type {RecipientChoice} from '../../workspace/TaskNotificationFields';
import {retentionNotice, type Scope} from './constants';
import type {Freeze, Inspection, Job, Preparation, Task} from './types';

export class ReviewError extends Error {}
export class RetentionExpired extends ReviewError {
  constructor() { super(retentionNotice); }
}
export function explain(error: unknown) {
  return error instanceof ReviewError ? error.message : '暂时无法核实结果，请检查网络和登录状态。';
}
export function check(condition: unknown): asserts condition {
  if (!condition) throw new ReviewError('返回记录与原任务不符，请联系管理员核对。');
}
export function taskId(value: string) {
  check(typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value));
  return value;
}

async function checked(response: Response) {
  if (response.ok && response.status !== 202) return response;
  const data = await response.json().catch(() => null);
  const detail = data?.detail ?? data?.error ?? data;
  const code = detail?.code ?? detail;
  if (response.status === 410 && code === 'FILE_RETENTION_EXPIRED') throw new RetentionExpired();
  if (response.status === 401) throw new ReviewError('登录已失效，请重新登录后核对原任务。');
  if (response.status === 403) throw new ReviewError('当前账号无法执行此操作，请核对登录状态和品牌权限。');
  if (response.status === 413) throw new ReviewError('文件或核对数据过大，请核对原表大小和活动范围。');
  if (code === 'ORIGINAL_NOT_FOUND') throw new ReviewError('找不到原表，请联系管理员核对归档。');
  if (response.status === 422) throw new ReviewError(typeof detail?.message === 'string'
    ? detail.message : '请核对原表、筛选条件、活动编号和任务时间。');
  throw new ReviewError('暂时无法核实结果，请检查网络或联系管理员核对任务。');
}

export async function sha256(bytes: ArrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), v => v.toString(16).padStart(2, '0')).join('');
}

export type Setup = {
  display_name: string;
  notification: (RecipientChoice & {enabled: true; remind_at?: string}) | null;
};
interface Receipt {
  execution_id: string;
  task_id: string;
  dispatch_state?: string;
  status?: string;
}

export function reviewApi(scope: Scope, signal: AbortSignal) {
  const {brand_id, application_id, shop_id} = scope;
  const query = new URLSearchParams({brand_id, application_id, shop_id});
  const executionPath = '/automation/my-review-executions';
  const jobs = 'anf/browser-comparisons';
  let clockOffsetMs: number | null = null;
  function observeClock(response: Response) {
    const raw = response.headers.get('date');
    if (raw) {
      const serverMs = Date.parse(raw);
      if (Number.isFinite(serverMs)) clockOffsetMs = serverMs - Date.now();
    }
    return response;
  }
  function matches(row: Partial<Scope> | Task) {
    return row.brand_id === brand_id && row.application_id === application_id &&
      row.shop_id === shop_id && (row.brand === undefined || row.brand === scope.brand);
  }
  async function request(path: string, body?: object, extra?: HeadersInit, params?: Record<string, string>) {
    signal.throwIfAborted();
    const search = new URLSearchParams(query);
    for (const [key, value] of Object.entries(params ?? {})) search.set(key, value);
    const headers = new Headers(extra);
    if (body) {
      if (!(body instanceof FormData)) headers.set('Content-Type', 'application/json');
      const csrf = csrfValue();
      if (csrf) headers.set('X-CSRF-Token', csrf);
    }
    return checked(await fetch('/api/p4/v1/' + path + '?' + search, {
      signal, headers, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      method: body ? 'POST' : 'GET', body: body instanceof FormData ? body : JSON.stringify(body),
    }).then(observeClock));
  }
  async function json<T>(...args: Parameters<typeof request>): Promise<T> {
    const data = await (await request(...args)).json();
    signal.throwIfAborted();
    return data;
  }
  async function task(id: string) {
    const row = await json<Task>('tasks/' + taskId(id));
    check(matches(row) && row.task_id === id);
    return row;
  }
  async function list(employee: string) {
    const items: Task[] = [];
    const cursors = new Set<string>();
    let cursor: string | null = '0';
    while (cursor !== null) {
      check(/^\d+$/.test(cursor) && !cursors.has(cursor));
      cursors.add(cursor);
      const page: {items: Task[]; next_cursor: string | null} = await json('tasks', undefined, undefined, {cursor});
      for (const row of page.items) {
        check(matches(row) && row.employee_id === employee && row.state && taskId(row.task_id));
        items.push(row);
      }
      cursor = page.next_cursor;
    }
    return items;
  }
  async function workbook<T extends {scope: Scope}>(action: 'inspections'|'previews'|'filter-values'|'preparations',
    file: File, header: number | null, selection: object = {}, key?: string) {
    const form = new FormData();
    form.set('file', file);
    if (header !== null) form.set('header_row', String(header));
    form.set('selection', JSON.stringify(selection));
    const data = await json<T>('anf/workbook-' + action, form, key ? {'Idempotency-Key': key} : undefined);
    check(matches(data.scope));
    return data;
  }
  async function lookup(key: string) {
    const params = {idempotency_key: key};
    const data = await json<{scope: Scope; status: string; task?: Task}>('anf/task-preparations', undefined, undefined, params);
    check(matches(data.scope) && data.status === 'FOUND' && data.task && matches(data.task));
    return data.task;
  }
  async function receipt(id: string): Promise<Receipt> {
    const response = await apiFetch(executionPath + '/' + taskId(id) + '?' +
      new URLSearchParams({brand_id, application_id}), {signal}).then(observeClock);
    return (await checked(response)).json();
  }
  async function coreOriginal(fileId: string) {
    const path = '/files/' + fileId;
    // Each click needs a fresh authorization, even after the previous one expires.
    const key = crypto.randomUUID?.() ?? Date.now() + '-' + Math.random().toString(36).slice(2);
    const response = await checked(await apiFetch(path + '/access-authorizations', {
      method: 'POST', signal, headers: {'Content-Type': 'application/json', 'Idempotency-Key': key},
      body: JSON.stringify({brand_id, operation: 'DOWNLOAD', reason: '活动复查原表下载'}),
    }).then(observeClock));
    const auth = await response.json();
    check(auth?.file_id === fileId);
    const params = new URLSearchParams({brand_id, authorization_id: taskId(auth.authorization_id)});
    return checked(await apiFetch(path + '/content?' + params, {signal}).then(observeClock));
  }
  async function dispatch(id: string, plan: Freeze, browser_setup: Setup): Promise<Receipt> {
    const due = plan.scheduled_for;
    const account = new TextEncoder().encode(JSON.stringify([brand_id, shop_id]));
    const envelope = {
      protocol_version: '1.1-draft.1', message_type: 'EXECUTION_REQUEST', source_application: 'ops-p4-review',
      task_id: taskId(id), task_type: 'review_browser', brand_id, application_id,
      target_account_ref: await sha256(account.buffer), execution_target: 'EMPLOYEE_AGENT',
      payload_schema_version: '1.0.0', payload_ref: id, idempotency_key: id,
      required_runtime_capabilities: ['review'], required_agent_version: '1.0.0',
      issued_at: plan.dispatch_issued_at, expires_at: new Date(Date.parse(due ?? plan.dispatch_issued_at) + 1800000).toISOString(),
      browser_setup,
    };
    signal.throwIfAborted();
    const response = await apiFetch(due ? '/automation/my-review-schedules' : executionPath, {
      method: 'POST', signal, headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(due ? {envelope, due_at: due} : envelope),
    }).then(observeClock);
    // The immediate dispatch endpoint returns its authoritative receipt with 202.
    if (response.status !== (due ? 201 : 202)) {
      await checked(response);
      throw new ReviewError('执行编号待确认，请核对原任务。');
    }
    return response.json();
  }
  return {
    scope, signal, task, list, workbook, lookup, dispatch, receipt,
    issuedAt(): string {
      const baseMs = Date.now() + (clockOffsetMs ?? 0);
      // 为 HTTP Date 的整秒精度、网络延迟和节点时差预留 5 秒。
      return new Date(baseMs - 5000).toISOString();
    },
    async shop() {
      const {items} = await json<{items: {shop_id: string; label: string}[]}>('pilot-shops');
      check(items.length === 1 && items[0].shop_id === shop_id);
      return items[0].label || shop_id;
    },
    async archive(file: File, header: number | null, key: string) {
      const data = await workbook<Inspection>('preparations', file, header, {}, key);
      return data;
    },
    async archived(key: string) {
      const data = await json<{scope: Scope; status: string; preparation: Preparation}>(
        'anf/workbook-preparations', undefined, undefined, {idempotency_key: key});
      check(matches(data.scope) && data.status === 'FOUND');
      return data.preparation;
    },
    async freeze(id: string, key: string, plan: Freeze) {
      const row = await json<Task>('anf/workbook-preparations/' + taskId(id) + '/freeze', plan, {'Idempotency-Key': key});
      check(row.task_id === id && matches(row));
      return row;
    },
    job(id: string, claim?: string) {
      return json<Job>(jobs, undefined, {'X-Anf-Job': 'get', 'X-Anf-Preparation': taskId(id),
        ...(claim && {'X-Anf-Claim': claim})});
    },
    update(action: 'create'|'claim'|'progress'|'finish'|'cancel', body: object) {
      return json<Job>(jobs, body, {'X-Anf-Job': action});
    },
    async original(row: Task) {
      const files = row.file_archive?.inputs?.files;
      const meta = row.original_file ?? (files?.length === 1 ? files[0] : undefined);
      const response = meta?.file_id === undefined
        ? await request('tasks/' + taskId(row.task_id) + '/original')
        : await coreOriginal(taskId(meta.file_id));
      const bytes = await response.arrayBuffer();
      if (!meta?.sha256 || !bytes.byteLength || meta.size !== bytes.byteLength || await sha256(bytes) !== meta.sha256)
        throw new ReviewError('无法确认原表完整性，已停止下载，请联系管理员核对归档。');
      const encoded = response.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
      const name = encoded ? decodeURIComponent(encoded) : meta.name || row.task_id + '.xlsx';
      signal.throwIfAborted();
      const file = new Blob([bytes], {type: meta.mime || response.headers.get('Content-Type') || ''});
      const link = document.createElement('a');
      link.href = URL.createObjectURL(file);
      link.download = name;
      link.click();
      window.setTimeout(URL.revokeObjectURL.bind(URL, link.href), 1000);
    },
  };
}
export type ReviewApi = ReturnType<typeof reviewApi>;

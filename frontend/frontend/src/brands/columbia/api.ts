import {apiFetch, csrfValue} from '../../api/http.js';
import {COLUMBIA_BRAND_ID, isColumbia, operations, roles} from './constants';
import type {ArchiveFile, Preview, Role, Submission, Task} from './types';

const root = '/api/p4/v1/columbia/reviews';
export const uncertain = '暂时无法核实原单，请先核对原单状态，勿重复创建或回传。';
export const expired = '原表和明细已过 180 天保留期，仍可查看永久保存的核心结论。';
export class ReviewError extends Error {}
export class InvalidInput extends ReviewError {}
export class RetentionExpired extends ReviewError {
  constructor() { super(expired); }
}

function identifier(value: string) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)) {
    throw new ReviewError('任务或文件编号无效，请联系管理员核对记录。');
  }
  return value;
}

async function checked(response: Response, validatesInput = false) {
  if (response.status === 200 || response.status === 201) return response;
  const data = await response.json().catch(() => null);
  const code = data?.error?.code ?? data?.code ?? data?.detail?.code ?? data?.detail;
  if (response.status === 410 && code === 'FILE_RETENTION_EXPIRED') throw new RetentionExpired();
  if (response.status === 401 || response.status === 403) throw new ReviewError('请重新登录并核对复查和文件访问权限。');
  if (response.status === 413) throw new ReviewError('文件过大，请将每张原表控制在 10 MiB 以内。');
  if (response.status === 422) {
    const reason = typeof data?.detail === 'string' && /[\u4e00-\u9fff]/.test(data.detail) ? data.detail : '';
    if (reason && validatesInput) throw new InvalidInput(reason);
    throw new ReviewError('请核对原表、工作表和所选列是否符合要求。');
  }
  if (code === 'COLLECTION_ALREADY_STARTED') throw new ReviewError('采集已开始，不能取消，请核对原单进度。');
  throw new ReviewError(uncertain);
}

function workbook({operation, parameters, files}: Submission, confirmed: boolean) {
  const form = new FormData();
  form.set('operation', operation);
  form.set('parameters', JSON.stringify({...parameters, confirmed}));
  for (const role of roles[operation === 'fixed-price-custom' ? 'fixed-price' : operation]) {
    const file = files[role];
    if (!file || !/\.xlsx$/i.test(file.name) || !file.size || file.size > 10 * 1024 * 1024) {
      throw new ReviewError('请为每个位置选择非空且不超过 10 MiB 的 .xlsx 文件。');
    }
    form.set(role, file);
  }
  return form;
}

function validate(task: Task, id?: string, employee?: string) {
  if (!task || !isColumbia(task.brand_id, task.application_id) || !task.employee_id ||
      (employee && task.employee_id !== employee) || (id && task.task_id !== id) ||
      task.shop_id !== 'sit-columbia-review' || task.execution_contract !== 'columbia-review-v2' ||
      !task.state || (task.operation !== 'fixed-price-custom' && !Object.hasOwn(operations, task.operation))) {
    throw new ReviewError('原单与当前应用或账号不符，请联系管理员核对。');
  }
  identifier(task.task_id);
  return task;
}

export function reviewApi(signal: AbortSignal, employee?: string) {
  async function request(path: string, body?: FormData | object, key?: string) {
    signal.throwIfAborted();
    const headers = new Headers();
    if (body) {
      const token = csrfValue();
      if (token) headers.set('X-CSRF-Token', token);
      if (!(body instanceof FormData)) headers.set('Content-Type', 'application/json');
      if (key) headers.set('Idempotency-Key', key);
    }
    return checked(await fetch(root + path, {
      signal, headers, method: body ? 'POST' : 'GET', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      body: body instanceof FormData ? body : JSON.stringify(body),
    }), body instanceof FormData || path.endsWith('/capture'));
  }

  async function taskRequest(id: string, suffix = '', body?: object) {
    const response = await request('/tasks/' + identifier(id) + suffix, body);
    return validate(await response.json(), id, employee);
  }

  async function list(key?: string) {
    const query = new URLSearchParams();
    if (key) query.set('idempotency_key', key);
    const tasks: Task[] = [];
    const seen = new Set<string>();
    for (;;) {
      const data = await (await request('/tasks' + (query.size ? '?' + query : ''))).json();
      if (!Array.isArray(data?.items)) throw new ReviewError(uncertain);
      for (const item of data.items) tasks.push(validate(item, undefined, employee));
      const cursor = data.next_cursor;
      if (cursor == null || cursor === '') return tasks;
      if (typeof cursor !== 'string' || seen.has(cursor)) throw new ReviewError(uncertain);
      seen.add(cursor);
      query.set('cursor', cursor);
    }
  }

  async function download(task: Task, kind: Role | 'report') {
    validate(task, undefined, employee);
    if (task.retention_state === 'DETAIL_PRUNED') throw new RetentionExpired();
    const report = kind === 'report';
    const file = report ? task.report : task.originals?.[kind];
    if (!file) throw new ReviewError('归档缺少文件校验信息，已停止下载，请联系管理员核对归档。');
    let response: Response;
    if (file.file_id != null) {
      const id = identifier(file.file_id);
      const path = '/files/' + id;
      const grant = await checked(await apiFetch(path + '/access-authorizations', {
        signal, method: 'POST', headers: {'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID()},
        body: JSON.stringify({brand_id: COLUMBIA_BRAND_ID, operation: 'DOWNLOAD', reason: report ? '下载复查报告' : '下载复查原表'}),
      }));
      const auth = await grant.json();
      if (auth?.file_id !== id) throw new ReviewError('授权与文件不符，请联系管理员核对。');
      const query = new URLSearchParams({brand_id: COLUMBIA_BRAND_ID, authorization_id: identifier(auth.authorization_id)});
      response = await checked(await apiFetch(path + '/content?' + query, {signal}));
    } else {
      response = await request('/tasks/' + task.task_id + (report ? '/report' : '/original?role=' + kind));
    }
    return verifyDownload(response, file, signal);
  }

  return {
    async preview(input: Submission): Promise<Preview> {
      const data = await (await request('/preview', workbook(input, false))).json();
      if (!Object.keys(input.files).every(role => Array.isArray(data?.workbooks?.[role]) &&
          data.workbooks[role].length && data.workbooks[role].every((s: unknown) => typeof s === 'string' && s))) {
        throw new ReviewError('没有读到完整的工作表清单，请核对原表并重新预览。');
      }
      return data;
    },
    async create(input: Submission, key: string) {
      return validate(await (await request('/tasks', workbook(input, true), key)).json(), undefined, employee);
    },
    list, download,
    get: (id: string) => taskRequest(id),
    change: (id: string, phase: 'COLLECTING' | 'CANCELLED') => taskRequest(id, '/collection-state', {phase}),
    capture: (id: string, records: object[]) => taskRequest(id, '/capture', {collection_complete: true, records}),
  };
}
export type ReviewApi = ReturnType<typeof reviewApi>;

async function verifyDownload(response: Response, meta: ArchiveFile, signal: AbortSignal) {
  const invalid = new ReviewError('文件大小或校验值不符，已停止下载，请联系管理员核对归档。');
  if (!Number.isSafeInteger(meta.size) || meta.size <= 0 || response.status !== 200) throw invalid;
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== meta.size) throw invalid;
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(hash, value => value.toString(16).padStart(2, '0')).join('') !== meta.sha256) throw invalid;
  signal.throwIfAborted();
  return {blob: new Blob([bytes]), name: meta.name};
}

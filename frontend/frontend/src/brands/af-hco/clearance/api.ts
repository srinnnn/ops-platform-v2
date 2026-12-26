import {apiFetch, csrfValue} from '../../../api/http.js';
import {check, RetentionExpired, ReviewError, sha256, taskId} from '../api';
import {isAfHcoBrandId} from '../constants';

export const modes = {new: '本期新增', merge: '合并分类', rebuild: '重建基线'} as const;
export type Mode = keyof typeof modes;
export class StalePreview extends ReviewError {}

export interface Archive {
  file_id: string;
  size: number;
  sha256: string;
  name: string;
}

export interface Plan {
  brand_id: string;
  application_id: string;
  employee_id?: string;
  task_id?: string;
  created_at?: string;
  read_only: true;
  mode: Mode;
  target_category: string;
  category_date: string;
  member_count: number;
  excluded_count: number;
  preview_sha256?: string;
  state?: 'COMPLETED' | 'ARCHIVE_PENDING';
  retention_state?: string;
  batches?: string[][];
  excluded_rows?: {source_row: number; code: string; reason: string}[];
  categories?: {id: string; name: string; member_count: number}[];
  original_file?: Archive;
  result_file?: Archive;
}

async function checked(response: Response) {
  if (response.status === 200 || response.status === 201) return response;
  const body = await response.json().catch(() => null);
  const detail = body?.detail ?? body?.error;
  const code = detail?.code ?? detail;
  if (response.status === 410 && code === 'FILE_RETENTION_EXPIRED') throw new RetentionExpired();
  if (response.status === 401) throw new ReviewError('登录已过期，请重新登录后核对原单。');
  if (response.status === 403) throw new ReviewError('权限不足，请联系管理员核对当前店铺授权。');
  if (response.status === 413) throw new ReviewError(detail?.message || '文件超过上传限制，请核对原表大小和归档限制。');
  if (response.status === 422) throw new ReviewError(detail?.message || '请核对清仓模式、日期、性别与原表格式。');
  if (code === 'PREVIEW_MISMATCH') throw new StalePreview('当前方案与预览不一致，请重新预览。');
  if (code === 'IDEMPOTENCY_CONFLICT') throw new ReviewError('原单已关联不同的方案，请在清仓历史中核对。');
  throw new ReviewError('暂时无法核实结果，请检查网络后核对原单。');
}

function base(brand: string) {
  check(isAfHcoBrandId(brand));
  return '/api/p3/v1/af-hco/clearance/' + brand;
}

function scope(plan: Plan, brand: string) {
  check(plan.read_only === true && plan.brand_id === brand && plan.application_id === 'p3-af-hco-clearance');
}

export async function clearance(brand: string, signal: AbortSignal,
  input: {id: string} | {form: FormData; key?: string; employee: string}) {
  const headers = new Headers();
  let path = base(brand);
  if ('id' in input) path += '/tasks/' + taskId(input.id);
  else {
    path += input.key ? '/tasks' : '/preview';
    if (input.key) headers.set('Idempotency-Key', input.key);
    const csrf = csrfValue();
    if (csrf) headers.set('X-CSRF-Token', csrf);
  }
  const response = await checked(await fetch(path, {
    method: 'id' in input ? 'GET' : 'POST', body: 'form' in input ? input.form : undefined,
    credentials: 'same-origin', redirect: 'error', cache: 'no-store', headers, signal,
  }));
  const plan: Plan = await response.json();
  signal.throwIfAborted();
  scope(plan, brand);
  if ('id' in input) check(plan.task_id === input.id);
  else if (input.key) {
    check(plan.task_id && taskId(plan.task_id) && plan.employee_id === input.employee);
    check(plan.retention_state === 'DETAIL_PRUNED' || plan.preview_sha256 === input.form.get('preview_sha256'));
  } else check(!plan.task_id && plan.preview_sha256 && /^[a-f0-9]{64}$/.test(plan.preview_sha256));
  return plan;
}

export async function pastTasks(brand: string, employee: string, cursor: string, signal: AbortSignal) {
  check(/^\d+$/.test(cursor));
  const response = await checked(await fetch(base(brand) + '/tasks?cursor=' + cursor, {
    credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
  }));
  const page: {items: Plan[]; next_cursor: string | null; read_only: true} = await response.json();
  signal.throwIfAborted();
  check(page.read_only === true);
  for (const row of page.items) {
    scope(row, brand);
    check(row.task_id && taskId(row.task_id) && row.employee_id === employee);
  }
  return page;
}

export async function download(brand_id: string, file: Archive, signal: AbortSignal) {
  check(isAfHcoBrandId(brand_id));
  const path = '/files/' + taskId(file.file_id);
  const grant = await checked(await apiFetch(path + '/access-authorizations', {
    method: 'POST', signal, headers: {'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID()},
    body: JSON.stringify({brand_id, operation: 'DOWNLOAD', reason: '清仓配置文件下载'}),
  }));
  const ticket = await grant.json();
  check(ticket.file_id === file.file_id);
  const params = new URLSearchParams({brand_id, authorization_id: taskId(ticket.authorization_id)});
  const response = await checked(await apiFetch(path + '/content?' + params, {signal}));
  const bytes = await response.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength !== file.size || await sha256(bytes) !== file.sha256)
    throw new ReviewError('文件大小或内容与归档不符，已停止下载，请联系管理员核对。');
  signal.throwIfAborted();
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([bytes]));
  link.download = file.name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

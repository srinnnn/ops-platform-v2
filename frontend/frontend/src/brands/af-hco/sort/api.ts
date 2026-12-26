import {apiFetch, csrfValue} from '../../../api/http.js';
import {check, RetentionExpired, ReviewError, sha256, taskId} from '../api';
import {isAfHcoBrandId} from '../constants';

export const categories = ['男上', '男下', '女上', '女下', '裙装'] as const;
export const grades = {SCENE_MODEL: '场景模特图', MODEL: '模特图', WHITE: '白底图'} as const;
type Product = {code: string; source_row: number; grade: keyof typeof grades};
export type Input = {
  listing_date: string;
  groups: {category: typeof categories[number]; new_products: Product[]; snapshot: string[]}[];
};
type Archive = {name: string; file_id: string; size: number; sha256: string};
export interface Plan {
  brand_id: string;
  application_id: string;
  read_only: true;
  listing_date: string;
  summary: {groups: number; new_products: number; changed_groups: number; issues: number};
  preview_sha256?: string;
  status?: 'PREVIEW_READY' | 'NEEDS_INPUT';
  task_id?: string;
  employee_id?: string;
  created_at?: string;
  state?: 'ARCHIVE_PENDING' | 'COMPLETED';
  retention_state?: string;
  groups?: {category: string; ordered_new_products: Product[]; before_order: string[];
    proposed_order: string[] | null; changed: boolean | null}[];
  result_file?: Archive;
}

const messages: Record<string, string> = {
  INVALID_LISTING_DATE: '请选择有效的上架日期。',
  INVALID_SOURCE_ROW: '请填写原清单中的行号，从第 2 行开始。',
  INVALID_PRODUCT_CODE: '货号不能为空、以 # 开头或超过 160 个字符，请核对清单和原顺序。',
  DUPLICATE_NEW_PRODUCT: '新品货号重复，请检查各分类，同一货号只能出现一次。',
  DUPLICATE_SOURCE_ROW: '清单行号重复，请按原表行号填写，不要按分类重新编号。',
  DUPLICATE_RULE_PRODUCT: '同一分类的原顺序中有重复货号，请核对后再预览。',
  IMAGE_GRADE_UNCONFIRMED: '请逐件确认新品图片级别。',
  INVALID_LIST: '每类最多 5,000 件新品、10,000 个原货号，请核对数量。',
  RULE_NOT_PUBLISHED: '分类规则尚未发布，请核实后再预览。',
  PREVIEW_MISMATCH: '方案与已确认的预览不一致，请重新预览。',
  IDEMPOTENCY_CONFLICT: '原单已关联不同方案，请在排序历史中核对。',
};
export class StalePreview extends ReviewError {}

async function checked(response: Response) {
  if (response.status === 200 || response.status === 201) return response;
  const body = await response.json().catch(() => null);
  const detail = body?.detail ?? body?.error;
  const code = detail?.code ?? detail;
  if (response.status === 410 && code === 'FILE_RETENTION_EXPIRED') throw new RetentionExpired();
  if (response.status === 401) throw new ReviewError('登录已过期，请重新登录后核对原单。');
  if (response.status === 403) throw new ReviewError('权限不足，请联系管理员核对当前店铺授权。');
  if (response.status === 413) throw new ReviewError('清单过大，请缩小范围后重新预览。');
  if (code === 'PREVIEW_MISMATCH') throw new StalePreview(messages[code]);
  throw new ReviewError(messages[code] || '暂时无法核实结果，请检查网络并在排序历史中核对原单。');
}

async function request(brand: string, path: string, signal: AbortSignal, data?: Input, key?: string) {
  check(isAfHcoBrandId(brand));
  const headers = new Headers();
  if (data) {
    headers.set('Content-Type', 'application/json');
    const csrf = csrfValue();
    if (csrf) headers.set('X-CSRF-Token', csrf);
    if (key) headers.set('Idempotency-Key', key);
  }
  const response = await checked(await fetch('/api/p3/v1/af-hco/sort/' + brand + path, {
    method: data ? 'POST' : 'GET', headers, body: data && JSON.stringify(data), signal,
    credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  }));
  const result = await response.json();
  signal.throwIfAborted();
  check(result.read_only === true);
  return result;
}

function scope(plan: Plan, brand: string) {
  check(plan.read_only === true && plan.brand_id === brand && plan.application_id === 'p3-af-hco-sort');
  check(Number.isSafeInteger(plan.summary?.new_products) && plan.summary.new_products > 0);
}

export type Confirmation = {key: string; data: Input & {preview_sha256: string}};
export async function preview(brand: string, data: Input, signal: AbortSignal) {
  const plan: Plan = await request(brand, '/preview', signal, data);
  scope(plan, brand);
  check(!plan.task_id && plan.listing_date === data.listing_date && plan.groups?.length === data.groups.length);
  check(plan.preview_sha256 && /^[a-f0-9]{64}$/.test(plan.preview_sha256));
  check(plan.status === 'PREVIEW_READY' || plan.status === 'NEEDS_INPUT');
  return plan;
}

export async function archive(brand: string, employee: string, input: Confirmation, signal: AbortSignal) {
  const plan: Plan = await request(brand, '/tasks', signal, input.data, input.key);
  scope(plan, brand);
  check(plan.task_id && taskId(plan.task_id) && plan.employee_id === employee);
  check(plan.retention_state === 'DETAIL_PRUNED' ||
    (plan.preview_sha256 === input.data.preview_sha256 && plan.state === 'COMPLETED' && plan.result_file));
  return plan;
}

export async function detail(brand: string, id: string, signal: AbortSignal, employee?: string) {
  const plan: Plan = await request(brand, '/tasks/' + taskId(id), signal);
  scope(plan, brand);
  check(plan.task_id === id && (!employee || plan.employee_id === employee));
  return plan;
}

export async function pastTasks(brand: string, employee: string, cursor: string, signal: AbortSignal) {
  check(/^\d+$/.test(cursor));
  const page: {items: Plan[]; next_cursor: string | null} = await request(brand, '/tasks?cursor=' + cursor, signal);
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
    body: JSON.stringify({brand_id, operation: 'DOWNLOAD', reason: '新品排序预览下载'}),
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

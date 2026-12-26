import {apiFetch, csrfValue} from '../../../api/http.js';
import {BAPE_BRAND_ID, BAPE_SHOP_ID} from '../constants';

const base = '/api/p3/v1/bape/promo';
export const kinds = {COUPON: '普通券', LADDER: '阶梯券', SALE: '折扣专区', PRICE: '调价直降'};
export type Kind = keyof typeof kinds;
type Scope = {brand_id: string; application_id: string; shop_id: string; read_only: boolean};
type Summary = {input_rows: number; changed_products?: number; changed_skus?: number;
  added?: number; removed?: number; unchanged?: number};
type Menu = {title: string; link: string; image_ref: string; visible: boolean};
type Period = {start: string; end: string};
export type Preview = Scope & {
  kind: Kind; name: string; preview_sha256: string; status: string; summary: Summary; observed_at: string;
  rules?: {claim: Period; use: Period; quantity: number; per_person: number; unit: string; benefit: string;
    channel?: string; tiers: {threshold: string | number; value: string}[]; replace_activity?: string};
  delta?: {removed: string[]}; previous_version?: string;
  navigation?: {zone: string; banner: string; before?: Menu; after?: Menu; state: string}[];
  rows: {source_row: number; state: string; plu?: string; product_code?: string; sku_code?: string;
    tag_price?: string; current_price?: string; target_price?: string; difference?: string;
    zone?: string; subcategory?: string; before_banners?: string[]; after_banners?: string[]}[];
  issues: {source_row?: number; plu?: string; code?: string; zone?: string; banner?: string; message: string}[];
};
export type Task = Scope & {
  task_id: string; state: string; summary: Summary; name: string; kind: Kind; preview?: Preview;
  preview_sha256: string; retention_state?: string;
  bundle_file?: {file_id: string; size: number; sha256: string};
};

class PromoError extends Error {}
export function message(error: unknown) {
  return error instanceof PromoError ? error.message : '暂时无法确认结果，请核对原单，勿重复建单。';
}

function id(value: string) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) {
    throw new PromoError('编号无效，请联系管理员核对归档。');
  }
  return value;
}

function verify<T extends Scope>(value: T) {
  if (value?.brand_id !== BAPE_BRAND_ID || value.application_id !== 'p3-bape-promo' ||
    value.shop_id !== BAPE_SHOP_ID || value.read_only !== true) {
    throw new PromoError('返回的店铺或应用不符，请重新进入工作台核对。');
  }
  return value;
}

async function checked(response: Response) {
  if (response.status === 200) return response;
  if (response.status === 410) throw new PromoError('文件已超过 180 天保留期，可查看原单摘要。');
  if ([401, 403].includes(response.status)) throw new PromoError('请重新登录并核对应用和文件权限。');
  if (response.status === 413) throw new PromoError('表格或明细过大，请精简格式和重复内容。');
  const detail = (await response.json().catch(() => null))?.detail;
  if ([422, 409].includes(response.status) && typeof detail === 'string' && /[一-龥]/.test(detail)) {
    throw new PromoError(detail);
  }
  throw new PromoError('暂时无法确认结果，请核对原单，勿重复建单。');
}

async function request(path: string, signal: AbortSignal, form?: FormData, key?: string) {
  const headers = new Headers();
  if (form) headers.set('X-CSRF-Token', csrfValue());
  if (key) headers.set('Idempotency-Key', key);
  const response = await fetch(base + path, {signal, headers, method: form ? 'POST' : 'GET', body: form,
    credentials: 'same-origin', redirect: 'error', cache: 'no-store'});
  return (await checked(response)).json();
}

function workbook(kind: Kind, file: File) {
  if (!/\.xlsx$/i.test(file.name) || !file.size || file.size > 1500000) {
    throw new PromoError('请选择非空且不超过 1.5 MB 的 .xlsx 原表。');
  }
  const data = new FormData();
  data.set('file', file);
  data.set('kind', kind);
  return data;
}

export async function preview(kind: Kind, file: File, signal: AbortSignal) {
  const result = verify<Preview>(await request('/preview', signal, workbook(kind, file)));
  if (result.kind !== kind || !/^[0-9a-f]{64}$/.test(result.preview_sha256)) {
    throw new PromoError('原表类型或摘要不符，请重新选择原表。');
  }
  return result;
}

export async function confirm(result: Preview, file: File, signal: AbortSignal) {
  const form = workbook(result.kind, file);
  form.set('preview_sha256', result.preview_sha256);
  const task = verify<Task>(await request('/tasks', signal, form, result.preview_sha256));
  if (task.preview_sha256 !== result.preview_sha256 || task.state !== 'COMPLETED') {
    throw new PromoError('归档结果待确认，请核对原单。');
  }
  return task;
}

export async function detail(taskId: string, signal: AbortSignal) {
  const task = verify<Task>(await request('/tasks/' + id(taskId), signal));
  if (task.task_id !== taskId) throw new PromoError('任务编号不符，请重新进入原单。');
  return task;
}

export async function history(signal: AbortSignal) {
  const rows: Task[] = [];
  const seen = new Set<string>();
  let cursor: string | null = '0';
  while (cursor !== null) {
    if (!/^\d+$/.test(cursor) || seen.has(cursor) || seen.size >= 100) {
      throw new PromoError('无法读完归档记录，请稍后重新打开工作台。');
    }
    seen.add(cursor);
    const page = await request('/tasks?cursor=' + cursor, signal);
    rows.push(...page.items.map(verify));
    cursor = page.next_cursor ?? null;
  }
  return rows;
}

export async function download(task: Task, signal: AbortSignal) {
  verify(task);
  const item = task.bundle_file;
  if (!item || task.retention_state === 'DETAIL_PRUNED') throw new PromoError('没有可用的归档文件，请核对原单。');
  const path = '/files/' + id(item.file_id);
  const grant = await checked(await apiFetch(path + '/access-authorizations', {
    signal, method: 'POST', headers: {'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID()},
    body: JSON.stringify({brand_id: BAPE_BRAND_ID, operation: 'DOWNLOAD', reason: '下载促销核对包'}),
  }));
  const ticket = await grant.json();
  if (ticket.file_id !== item.file_id) throw new PromoError('文件与授权不符，已停止下载，请联系管理员。');
  const params = new URLSearchParams({brand_id: BAPE_BRAND_ID, authorization_id: id(ticket.authorization_id)});
  const bytes = await (await checked(await apiFetch(path + '/content?' + params, {signal}))).arrayBuffer();
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
  if (!bytes.byteLength || bytes.byteLength !== item.size || hex !== item.sha256) {
    throw new PromoError('文件校验失败，已停止下载，请联系管理员。');
  }
  signal.throwIfAborted();
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([bytes], {type: 'application/zip'}));
  link.download = 'BAPE-' + kinds[task.kind] + '-' + id(task.task_id) + '.zip';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

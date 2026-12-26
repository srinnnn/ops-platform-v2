import {apiFetch, csrfValue} from '../../../api/http.js';
import {sha256Hex} from '../api';

const base = '/api/p3/v1/aape/promo';
export const applicationId = 'p3-aape-promo';
export const expired = '导入包已过 180 天保留期，仍可查看活动摘要。';
const invalid = '记录与当前店铺或任务不符，请重新核对应用和原单。';
const integrity = '文件完整性校验失败，已停止下载，请联系管理员核对归档。';

type Scope = {brand_id: string; application_id: string; shop_id: string; store_name: string; read_only: true};
type Product = {
  source_row: number; plu: string; state: 'ADDED' | 'REMOVED' | 'UNCHANGED' | 'CHANGED';
  zone?: string; subcategory?: string; before_banners?: string[]; after_banners?: string[];
  current_price?: string; target_price?: string; difference?: string;
};
type Menu = {title: string; image: string; visible: string; link: string};
export type Preview = Scope & {
  preview_sha256: string; name: string; kind: string; rows: Product[]; removed?: Product[];
  rules: Record<string, string | number>; tiers?: {门槛: string | number; 优惠值: string | number}[];
  navigation?: {zone: string; banner: string; before: Menu | null; after: Menu}[];
};
export type Task = Scope & {
  task_id: string; employee_id: string; state: string; preview_sha256: string;
  result: {kind: string; name: string; count: number; changed: number; removed: number};
  retention_state?: string; preview?: Preview;
  bundle?: {name: string; file_id?: string; size: number; sha256: string};
};

export class PromoError extends Error {
  constructor(message: string, readonly issues: string[] = []) { super(message); }
}
export class InvalidPreview extends PromoError {}

function id(value: string) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw new PromoError(invalid);
  return value;
}

async function checked(response: Response) {
  if (response.status === 200) return response;
  const data = await response.json().catch(() => null);
  const code = data?.error?.code ?? data?.detail?.code ?? data?.detail ?? data?.code;
  if (response.status === 410 && code === 'FILE_RETENTION_EXPIRED') throw new PromoError(expired);
  if ([401, 403, 404].includes(response.status)) throw new PromoError('请核对登录账号、当前店铺及应用权限。');
  if (response.status === 413) throw new PromoError('文件超出限制，请检查原表大小和行数。');
  if (response.status === 422) {
    const issues = data?.detail?.issues;
    throw new InvalidPreview('请按提示核对原表后重新选择文件。', Array.isArray(issues) ? issues : ['请使用有效的 .xlsx 活动原表。']);
  }
  if (code === 'PREVIEW_CHANGED') throw new InvalidPreview('原表或店铺信息有变，请重新选择文件并核对预览。');
  throw new PromoError('结果尚未确认，请核对原单，勿重复提交。');
}

function scope(row: Scope, brand: string) {
  if (!brand || row?.brand_id !== brand || row.application_id !== applicationId || row.read_only !== true ||
    typeof row.shop_id !== 'string' || !/^[1-9]\d*$/.test(row.shop_id) || !row.store_name?.trim()) {
    throw new PromoError(invalid);
  }
}

function task(row: Task, brand: string, taskId?: string) {
  scope(row, brand);
  id(row.task_id);
  if (!row.result || !row.state || (taskId && taskId !== row.task_id)) throw new PromoError(invalid);
  if (row.preview) {
    scope(row.preview, brand);
    if (row.preview.shop_id !== row.shop_id || row.preview.preview_sha256 !== row.preview_sha256) throw new PromoError(invalid);
  }
  return row;
}

export function promoApi(brand: string, signal: AbortSignal) {
  async function request(path: string, file?: File, plan?: Preview, key?: string) {
    const params = new URLSearchParams({brand_id: brand, application_id: applicationId});
    const headers = new Headers();
    let body;
    if (file) {
      if (!/\.xlsx$/i.test(file.name) || !file.size || file.size > 10 * 1024 * 1024)
        throw new PromoError('请选择非空且不超过 10 MiB 的 .xlsx 原表。');
      body = new FormData();
      body.set('file', file);
      if (plan) {
        params.set('shop_id', plan.shop_id);
        body.set('preview_sha256', plan.preview_sha256);
      }
      const csrf = csrfValue();
      if (csrf) headers.set('X-CSRF-Token', csrf);
      if (key) headers.set('Idempotency-Key', key);
    }
    const url = base + path + (path.includes('?') ? '&' : '?') + params;
    return checked(await fetch(url, {method: body ? 'POST' : 'GET', headers, body, signal,
      credentials: 'same-origin', redirect: 'error', cache: 'no-store'}));
  }

  return {
    async preview(file: File): Promise<Preview> {
      const plan = await (await request('/preview', file)).json();
      scope(plan, brand);
      if (!/^[a-f0-9]{64}$/.test(plan.preview_sha256) || !Array.isArray(plan.rows) || !plan.rows.length)
        throw new PromoError(invalid);
      return plan;
    },
    async confirm(file: File, plan: Preview, key: string) {
      const row = task(await (await request('/tasks', file, plan, key)).json(), brand);
      if (row.shop_id !== plan.shop_id || row.preview_sha256 !== plan.preview_sha256) throw new PromoError(invalid);
      return row;
    },
    async history(key?: string) {
      const result: Task[] = [];
      const seen = new Set<string>();
      const params = new URLSearchParams();
      if (key) params.set('idempotency_key', key);
      for (;;) {
        const page = await (await request('/tasks?' + params)).json();
        if (!Array.isArray(page?.items)) throw new PromoError(invalid);
        for (const row of page.items) result.push(task(row, brand));
        const next = page.next_cursor;
        if (next == null) return result;
        if (typeof next !== 'string' || !/^\d+$/.test(next) || seen.has(next) || seen.size >= 99)
          throw new PromoError('任务清单未能完整读取，请稍后重新查看。');
        seen.add(next);
        params.set('cursor', next);
      }
    },
    async detail(taskId: string) {
      return task(await (await request('/tasks/' + id(taskId))).json(), brand, taskId);
    },
    async download(row: Task) {
      task(row, brand);
      if (row.retention_state === 'DETAIL_PRUNED') throw new PromoError(expired);
      const meta = row.bundle;
      if (row.state !== 'COMPLETED' || !meta) throw new PromoError(integrity);
      let response: Response;
      if (meta.file_id != null) {
        const fileId = id(meta.file_id);
        const root = '/files/' + fileId;
        const grant = await checked(await apiFetch(root + '/access-authorizations', {
          signal, method: 'POST', headers: {'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID()},
          body: JSON.stringify({brand_id: brand, operation: 'DOWNLOAD', reason: '下载促销待核对导入包'}),
        }));
        const ticket = await grant.json();
        if (ticket?.file_id !== fileId) throw new PromoError(integrity);
        const params = new URLSearchParams({brand_id: brand, authorization_id: id(ticket.authorization_id)});
        response = await checked(await apiFetch(root + '/content?' + params, {signal}));
      } else {
        response = await request('/tasks/' + row.task_id + '/bundle');
      }
      const bytes = await response.arrayBuffer();
      if (!bytes.byteLength || bytes.byteLength !== meta.size || await sha256Hex(bytes) !== meta.sha256)
        throw new PromoError(integrity);
      signal.throwIfAborted();
      return new Blob([bytes], {type: 'application/zip'});
    },
  };
}

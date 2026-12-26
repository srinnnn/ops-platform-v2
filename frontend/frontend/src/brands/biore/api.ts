import {apiFetch, csrfValue} from '../../api/http.js';
import {BIORE_BRAND_ID, BIORE_EXECUTION_CONTRACT, isBioreScope} from './constants';
import type {Inspection, Mapping, Task} from './types';

const base = '/api/p4/v1/biore/reviews';
export const expired = '原表和整合审计包已超过 180 天保留期，仍可查看永久结论摘要。';
export const uncertain = '暂时无法确认结果，已保留原单。请核对原单进度，勿重复提交。';
export class ReviewError extends Error {}
export class MappingRejected extends ReviewError {}
export type FileKind = 'original' | 'audit-bundle';
export type Failure = 'LOGIN_REQUIRED' | 'WRONG_SHOP' | 'CAPTURE_INCOMPLETE';
type Transition = {phase: 'COLLECTING' | 'CANCELLED'} | {phase: 'FAILED'; reason: Failure};

function identifier(value: string) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new ReviewError('记录编号无效，请联系管理员核对。');
  }
  return value;
}

export async function sha256(bytes: ArrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function checked(response: Response, preparation = false) {
  if (response.status === 200 || response.status === 201) return response;
  const data = await response.json().catch(() => null);
  const code = data?.error?.code ?? data?.detail?.code ?? data?.detail ?? data?.code;
  if (response.status === 410 && code === 'FILE_RETENTION_EXPIRED') throw new ReviewError(expired);
  if ([401, 403].includes(response.status)) throw new ReviewError('请核对登录账号、应用和文件权限后再查看原单。');
  if (response.status === 422 && preparation && typeof code === 'string' &&
      /机制表|工作表|工作簿|表头|商品|金额|优惠券|加赠|列|公式|表单|文件名/.test(code)) {
    throw new MappingRejected('未通过机制表校验。请检查商品 ID、重复行、金额和列映射，重新计算公式并保存后再试。');
  }
  if (response.status === 413) throw new ReviewError('文件或工作表过大，请核对文件大小和 2000 行限制。');
  if (response.status === 422) throw new ReviewError('数据校验未通过，请核对原表、店铺和商品范围。');
  if (code === 'COLLECTION_ALREADY_STARTED') throw new ReviewError('原单已开始采集，不能取消，请查看原单进度。');
  throw new ReviewError(uncertain);
}

export function bioreApi(employee: string, signal: AbortSignal) {
  if (!employee) throw new ReviewError('请先登录再查看复查任务。');
  function validate(row: Task, id?: string) {
    if (!row || !isBioreScope(row.brand_id, row.application_id) || row.employee_id !== employee ||
        row.execution_contract !== BIORE_EXECUTION_CONTRACT || !row.state || (id && row.task_id !== id)) {
      throw new ReviewError('任务与当前账号或应用不符，请联系管理员核对原单。');
    }
    identifier(row.task_id);
    return row;
  }
  async function request(path: string, body?: object, key?: string) {
    signal.throwIfAborted();
    const headers = new Headers();
    if (body) {
      const csrf = csrfValue();
      if (csrf) headers.set('X-CSRF-Token', csrf);
      if (!(body instanceof FormData)) headers.set('Content-Type', 'application/json');
      if (key) headers.set('Idempotency-Key', key);
    }
    const response = await fetch(base + path, {
      signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers,
      method: body ? 'POST' : 'GET', body: body instanceof FormData ? body : JSON.stringify(body),
    });
    return checked(response, path === '/preparations');
  }
  function workbook(file: File, mapping?: Mapping) {
    if (!/\.xlsx$/i.test(file.name) || !file.size || file.size > 20 * 1024 * 1024) {
      throw new ReviewError('请选择非空且不超过 20 MiB 的 .xlsx 机制表。');
    }
    const form = new FormData();
    form.set('file', file);
    if (mapping) form.set('mapping', JSON.stringify(mapping));
    return form;
  }
  async function task(id: string, suffix = '', body?: object) {
    const response = await request('/tasks/' + identifier(id) + suffix, body);
    return validate(await response.json(), id);
  }
  async function download(row: Task, kind: FileKind) {
    validate(row);
    if (row.retention_state === 'DETAIL_PRUNED') throw new ReviewError(expired);
    const original = kind === 'original';
    const meta = original ? row.original_file : row.audit_file;
    const invalid = new ReviewError('文件大小或摘要校验未通过，已停止下载，请联系管理员核对归档。');
    if (meta && (!Number.isSafeInteger(meta.size) || meta.size < 1 || !/^[a-f0-9]{64}$/.test(meta.sha256))) throw invalid;
    let response: Response;
    if (meta?.file_id != null) {
      const root = '/files/' + identifier(meta.file_id);
      const brand_id = BIORE_BRAND_ID;
      const grant = await checked(await apiFetch(root + '/access-authorizations', {
        signal, method: 'POST', headers: {'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID()},
        body: JSON.stringify({brand_id, operation: 'DOWNLOAD', reason: original ? '下载活动机制原表' : '下载整合审计包'}),
      }));
      const auth = await grant.json();
      if (auth?.file_id !== meta.file_id) throw invalid;
      const query = new URLSearchParams({brand_id, authorization_id: identifier(auth.authorization_id)});
      response = await checked(await apiFetch(root + '/content?' + query, {signal}));
    } else {
      response = await request('/tasks/' + identifier(row.task_id) + '/' + kind);
    }
    const bytes = await response.arrayBuffer();
    if (response.status !== 200 || !bytes.byteLength) throw invalid;
    const mime = original ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/zip';
    if (meta) {
      if (bytes.byteLength !== meta.size || await sha256(bytes) !== meta.sha256) throw invalid;
    } else {
      // P4 仅返回就绪标志时，由原单接口先核对归档大小及 SHA-256。
      const header = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 4));
      if (response.headers.get('content-type')?.split(';')[0] !== mime ||
          Number(response.headers.get('content-length')) !== bytes.byteLength ||
          header.join() !== '80,75,3,4') throw invalid;
    }
    signal.throwIfAborted();
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([bytes], {type: mime}));
    link.download = original ? '碧柔机制表-' + row.task_id + '.xlsx' : '碧柔整合审计包-' + row.task_id + '.zip';
    try { link.click(); } finally { window.setTimeout(() => URL.revokeObjectURL(link.href), 1000); }
  }

  return {
    download,
    async inspect(file: File): Promise<Inspection> {
      const data: Inspection = await (await request('/inspection', workbook(file))).json();
      if (!Array.isArray(data?.sheets) || !data.sheets.length ||
          data.sheets.some(sheet => !sheet.name || !sheet.suggested_mapping || !Array.isArray(sheet.missing) ||
            !Array.isArray(sheet.sample_rows) || !sheet.sample_rows.every(Array.isArray))) {
        throw new ReviewError('无法读取工作表预览，请核对文件格式后重新选择。');
      }
      return data;
    },
    async create(file: File, mapping: Mapping, key: string) {
      return validate(await (await request('/preparations', workbook(file, mapping), key)).json());
    },
    async lookup(key: string) {
      const data = await (await request('/preparations?idempotency_key=' + encodeURIComponent(key))).json();
      if (data?.status !== 'FOUND') throw new ReviewError(uncertain);
      return validate(data.task);
    },
    async list() {
      const rows: Task[] = [];
      const seen = new Set<string>();
      let cursor = '';
      do {
        const page = await (await request('/tasks' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''))).json();
        if (!Array.isArray(page?.items) || !Object.hasOwn(page, 'next_cursor') || seen.size >= 100) {
          throw new ReviewError(uncertain);
        }
        for (const row of page.items) rows.push(validate(row));
        cursor = page.next_cursor;
        if (cursor != null && (typeof cursor !== 'string' || seen.has(cursor))) throw new ReviewError(uncertain);
        seen.add(cursor);
      } while (cursor);
      return rows;
    },
    getTask: (id: string) => task(id),
    transition: (id: string, change: Transition) => task(id, '/collection-state', change),
    capture: (id: string, capture: object) => task(id, '/capture', capture),
    acknowledge: (id: string, resultId?: string) => task(id, '/acknowledgements',
      resultId === undefined ? {confirm_all: true} : {result_id: resultId}),
  };
}

export type ReviewApi = ReturnType<typeof bioreApi>;

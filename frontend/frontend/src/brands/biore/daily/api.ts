import {apiFetch, csrfValue} from '../../../api/http.js';
import {sha256} from '../api';
import {BIORE_BRAND_ID} from '../constants';

const base = '/api/p1/v1/biore/daily';
export const expired = '原表、日报和制作明细已超过 180 天保留期，仍可查看永久摘要。';
export const uncertain = '暂时无法核实原单，系统会继续查询。请勿重复提交。';
export class DailyError extends Error {}
export const message = (e: unknown) => e instanceof DailyError ? e.message : uncertain;
export const ledger = (employee: string) => JSON.stringify([employee, BIORE_BRAND_ID, 'p1-biore-daily']);

export interface Summary {
  order_amount: string;
  visitors: number;
  file_count: number;
  exception_count: number;
}
export interface Preview {
  report_date: string;
  fingerprint: string;
  summary: Summary;
  sources: {name: string; rows: number}[];
  exceptions: {message: string}[];
}
export interface Artifact {
  file_id: string;
  name: string;
  sha256: string;
  size: number;
  kind: 'original' | 'report' | 'exceptions' | 'record';
}
export interface Run {
  employee_id: string;
  brand_id: string;
  application_id: string;
  task_id: string;
  report_date: string;
  state: 'PROCESSING' | 'COMPLETED';
  retention_state?: string;
  summary?: Summary;
  files?: Artifact[];
  originals?: {name: string}[];
  idempotency_key?: string;
  fingerprint?: string;
}

function id(value: string) {
  if (!value || typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new DailyError(uncertain);
  return value;
}

async function checked(response: Response) {
  if (response.status === 200 || response.status === 201) return response;
  const body = await response.json().catch(() => null);
  const code = body?.error?.code ?? body?.detail ?? body?.code;
  if (response.status === 410 && code === 'FILE_RETENTION_EXPIRED') throw new DailyError(expired);
  if (code === 'IDEMPOTENCY_CONFLICT') throw new DailyError('原表与原单不一致，请重新选择相同日期和文件。');
  if ([401, 403].includes(response.status)) throw new DailyError('请核对登录账号、日报和文件权限后查看原单。');
  if ([413, 422].includes(response.status)) {
    throw new DailyError(typeof code === 'string' && /[\u4e00-\u9fff]/.test(code) ? code : '请核对表头、日期和文件大小。');
  }
  throw new DailyError(uncertain);
}

export function dailyApi(employee: string, signal: AbortSignal) {
  function validate(row: Run, taskId?: string) {
    if (!employee || row?.employee_id !== employee || row.brand_id !== BIORE_BRAND_ID ||
        row.application_id !== 'p1-biore-daily' || (taskId && row.task_id !== taskId) ||
        !['PROCESSING', 'COMPLETED'].includes(row.state) || !/^\d{4}-\d{2}-\d{2}$/.test(row.report_date) ||
        (row.state === 'COMPLETED' && !row.summary)) throw new DailyError(uncertain);
    id(row.task_id);
    return row;
  }
  async function request(path: string, body?: FormData, key?: string) {
    signal.throwIfAborted();
    const headers = new Headers();
    if (body) {
      const csrf = csrfValue();
      if (csrf) headers.set('X-CSRF-Token', csrf);
      if (key) headers.set('Idempotency-Key', id(key));
    }
    const response = await checked(await fetch(base + path, {
      signal, headers, body, method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    }));
    return response.json();
  }
  function form(date: string, files: File[]) {
    if (!date || !files.length || files.length > 5 ||
        files.some(file => !/\.xlsx$/i.test(file.name) || !file.size || file.size > 20 * 1024 ** 2)) {
      throw new DailyError('请选择日期和 1 至 5 份非空 .xlsx 文件，每份不超过 20 MiB。');
    }
    const data = new FormData();
    data.set('report_date', date);
    files.forEach(file => data.append('file', file));
    return data;
  }
  async function detail(taskId: string) {
    const row = validate(await request('/runs/' + id(taskId)), taskId);
    if (row.state === 'PROCESSING') id(row.idempotency_key ?? '');
    return row;
  }
  async function lookup(key: string | null) {
    const seen = new Set<string>();
    let cursor = '0';
    do {
      if (seen.has(cursor) || !/^\d+$/.test(cursor)) throw new DailyError(uncertain);
      seen.add(cursor);
      const query = key ? 'idempotency_key=' + id(key) : 'cursor=' + cursor;
      const page = await request('/runs?' + query);
      if (!Array.isArray(page?.items) || !Object.hasOwn(page, 'next_cursor')) throw new DailyError(uncertain);
      const rows = page.items.map((row: Run) => validate(row));
      if (key && rows.length !== 1) throw new DailyError(uncertain);
      const match = key ? rows[0] : rows.find((row: Run) => row.state === 'PROCESSING');
      if (match) {
        const row = await detail(match.task_id);
        if (key && row.state === 'PROCESSING' && row.idempotency_key !== key) throw new DailyError(uncertain);
        return row;
      }
      cursor = page.next_cursor;
    } while (cursor != null);
  }
  async function download(row: Run, file: Artifact) {
    validate(row);
    if (row.retention_state === 'DETAIL_PRUNED') throw new DailyError(expired);
    const invalid = new DailyError('归档文件校验未通过，已停止下载，请联系管理员核对原单。');
    if (!row.files?.includes(file) || !Number.isSafeInteger(file.size) || file.size < 1 ||
        !/^[a-f0-9]{64}$/.test(file.sha256)) throw invalid;
    const path = '/files/' + id(file.file_id);
    const brand_id = BIORE_BRAND_ID;
    const response = await checked(await apiFetch(path + '/access-authorizations', {
      signal, method: 'POST', headers: {'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID()},
      body: JSON.stringify({brand_id, operation: 'DOWNLOAD', reason: '碧柔日报归档文件下载'}),
    }));
    const grant = await response.json();
    if (grant?.file_id !== file.file_id) throw invalid;
    const query = new URLSearchParams({brand_id, authorization_id: id(grant.authorization_id)});
    const content = await checked(await apiFetch(path + '/content?' + query, {signal}));
    const bytes = await content.arrayBuffer();
    if (content.status !== 200 || bytes.byteLength !== file.size || await sha256(bytes) !== file.sha256) throw invalid;
    signal.throwIfAborted();
    const link = document.createElement('a');
    link.download = file.name;
    link.href = URL.createObjectURL(new Blob([bytes], {type: 'application/octet-stream'}));
    try { link.click(); } finally { window.setTimeout(() => URL.revokeObjectURL(link.href), 1000); }
  }
  return {
    detail, lookup, download,
    async preview(date: string, files: File[]): Promise<Preview> {
      const result = await request('/preview', form(date, files));
      if (result?.report_date !== date || !result.summary || !Array.isArray(result.exceptions) ||
          !Array.isArray(result.sources) || !/^[a-f0-9]{64}$/.test(result.fingerprint)) {
        throw new DailyError('无法核对预览结果，请检查原表后重试。');
      }
      return result;
    },
    async run(date: string, files: File[], key: string) {
      const row = validate(await request('/runs', form(date, files), key));
      if (row.report_date !== date) throw new DailyError(uncertain);
      return row;
    },
  };
}

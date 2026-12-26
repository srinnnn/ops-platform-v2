import {apiFetch, csrfValue} from '../../../api/http.js';
import {check, RetentionExpired, ReviewError, sha256, taskId} from '../api';
import {isAfHcoBrandId} from '../constants';

export interface DailyFile {
  file_id: string;
  name: string;
  size: number;
  sha256: string;
  slot: string;
}

export interface Report {
  task_id?: string;
  brand_id: string;
  employee_id?: string;
  application_id: string;
  state: 'COMPLETED' | 'PARTIAL' | 'FAILED' | 'ARCHIVE_PENDING';
  report_date: string;
  comparison_date?: string;
  report_text?: string;
  error?: string;
  prior_error?: string;
  retention_state?: string;
  summary?: {gross_sales: string; net_sales: string; buyers: number; units: number};
  original_files?: DailyFile[];
  result_file?: DailyFile;
}

async function checked(response: Response) {
  if (response.status === 200 || response.status === 201) return response;
  const body = await response.json().catch(() => null);
  const detail = body?.detail ?? body?.error;
  if (response.status === 410 && (detail?.code ?? detail) === 'FILE_RETENTION_EXPIRED') throw new RetentionExpired();
  if (response.status === 401) throw new ReviewError('登录已过期，请重新登录后查看原任务。');
  if (response.status === 403) throw new ReviewError('当前账号没有操作权限，请联系管理员核对店铺授权。');
  if (response.status === 413) throw new ReviewError(detail?.message || '上传内容超过 32 MiB，请精简原表后重试。');
  if (response.status === 422) throw new ReviewError(detail?.message || '请核对支付日、店铺和原表格式。');
  throw new ReviewError('暂时无法核实结果，请检查网络后再核对原任务。');
}

export async function dailyReport(brandId: string, signal: AbortSignal,
  input: {id: string} | {form: FormData; key?: string; employee: string}) {
  check(isAfHcoBrandId(brandId));
  const headers = new Headers();
  let path = '/api/p1/v1/af-hco/daily/' + brandId;
  if ('id' in input) {
    path += '/reports/' + taskId(input.id);
  } else {
    path += input.key ? '/reports' : '/preview';
    if (input.key) headers.set('Idempotency-Key', input.key);
    const csrf = csrfValue();
    if (csrf) headers.set('X-CSRF-Token', csrf);
  }
  const response = await checked(await fetch(path, {
    method: 'id' in input ? 'GET' : 'POST', body: 'form' in input ? input.form : undefined,
    headers, signal, redirect: 'error', credentials: 'same-origin', cache: 'no-store',
  }));
  const report: Report = await response.json();
  signal.throwIfAborted();
  check(report.brand_id === brandId && report.application_id === 'p1-af-hco-daily');
  if ('id' in input) check(report.task_id === input.id);
  else if (input.key) check(report.task_id && taskId(report.task_id) && input.employee === report.employee_id);
  else check(!report.task_id);
  return report;
}

export async function downloadDailyFile(brand_id: string, file: DailyFile, signal: AbortSignal) {
  check(isAfHcoBrandId(brand_id));
  const path = '/files/' + taskId(file.file_id);
  const auth = await checked(await apiFetch(path + '/access-authorizations', {
    method: 'POST', signal, headers: {'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID()},
    body: JSON.stringify({brand_id, operation: 'DOWNLOAD', reason: '每日报数文件下载'}),
  }));
  const ticket = await auth.json();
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

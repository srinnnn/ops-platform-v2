import { csrfValue } from '../api/http.js';
import { ApiError } from '../api/core';

export const dailyApp = 'p1-anf-hco-daily-report';
export const dailyBrands: Readonly<Record<string, string>> = {
  e4df136a99874a164cf5910e8f8921c9: 'ANF',
  ac21743329a6a4f80f7be4438c19c5ef: 'HCO',
};
export const states = { PENDING: '正在处理', COMPLETED: '已生成', PARTIAL: '部分完成', FAILED: '生成失败' };
export type DailyReport = {
  task_id: string; brand: string; report_date: string; state: keyof typeof states;
  archive_status: 'ARCHIVED' | 'PENDING' | 'NOT_APPLICABLE';
  report_text?: string | null; error?: string | null; prior_error?: string | null;
};
export function checkedReport(row: DailyReport, brand: string): DailyReport {
  if (!row || row.brand !== brand || !/^[\w-]{1,128}$/.test(row.task_id || '') ||
    !Object.hasOwn(states, row.state) || !['ARCHIVED','PENDING','NOT_APPLICABLE'].includes(row.archive_status) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(row.report_date) ||
    [row.report_text,row.error,row.prior_error].some(value => value != null && typeof value !== 'string'))
    throw new Error('日报记录与当前店铺不符或格式有误，请重新读取。');
  return row;
}
const inputErrors: Record<string, string> = {
  INVALID_DAILY_MANIFEST: '请核对报数日、工作表名和退款导出时间。报数日须已结束，导出时间不能晚于当前时间。',
  INVALID_DAILY_XLSX: '工作簿无法读取，请选择完整的 XLSX 原表。',
  DAILY_STORE_MISMATCH: '工作区与确认店铺不一致，请重新进入该品牌。',
  DAILY_XLSX_NAME_REQUIRED: '请使用有效的 XLSX 文件名。',
};
export async function dailyRequest(brandId: string, suffix: string, signal: AbortSignal, write?: { form?: FormData; key?: string }) {
  if (!Object.hasOwn(dailyBrands, brandId)) throw new Error('当前品牌未接入此日报。');
  const headers = new Headers();
  if (write) {
    const csrf = csrfValue();
    if (!csrf) throw new ApiError(403, 'CSRF_FAILED');
    headers.set('X-CSRF-Token', csrf);
    if (write.key) headers.set('Idempotency-Key', write.key);
  }
  const response = await fetch('/p1/' + brandId + '/' + dailyApp + '/api/daily-reports' + suffix, {
    method: write ? 'POST' : 'GET', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    signal, headers, body: write?.form,
  });
  if (response.status === 401) {
    if (!signal.aborted) window.dispatchEvent(new CustomEvent('portal-auth-expired'));
    throw new ApiError(401, 'UNAUTHENTICATED');
  }
  if (response.status === 403) throw new ApiError(403, 'PERMISSION_DENIED');
  if (!response.ok || response.status === 202) {
    if (response.status === 413) throw new Error('文件超过上传容量，请核对文件大小后再提交。');
    if (response.status === 404) throw new Error('此品牌的日报服务或该记录尚不可用。');
    const error = await response.json().catch(() => null);
    throw new Error(inputErrors[error?.detail] || (write ? '提交结果待核对。请先查看最近日报，再用同一批资料重试。' : '暂时无法读取日报，请重新读取。'));
  }
  return response;
}

export function reportSubmission(form: HTMLFormElement, store: string) {
  const data = new FormData(form);
  const upload = new FormData();
  const field = (name: string) => String(data.get(name) || '').trim();
  let count = 0, bytes = 0;
  function files(prefix: string, kind: string) {
    return data.getAll(prefix + '-' + kind).filter((value): value is File => value instanceof File && !!value.name).map((file, i) => {
      if (!file.size || !/\.xlsx$/i.test(file.name)) throw new Error('请选择有内容的 XLSX 原表。');
      ++count;
      bytes += file.size;
      const slot = prefix + '-' + kind + '-' + (i + 1);
      upload.append(slot, file);
      return slot;
    });
  }
  function period(prefix: string) {
    const traffic = files(prefix,'traffic').map(slot => ({slot, sheet_name:field(prefix+'-sheet')}));
    const orders = files(prefix,'orders')[0];
    const refunds = files(prefix,'refunds');
    const cutoff = field(prefix+'-cutoff');
    if (!traffic.length || !orders || (prefix === 'current' && !refunds.length)) throw new Error('请补齐该期间所需的流量、订单及本期退款原表。');
    if (!!refunds.length !== !!cutoff) throw new Error('退款原表和实际导出时间须一起填写。');
    return {traffic, orders, refunds, ...(cutoff ? {refund_exported_at:cutoff+'+08:00'} : {})};
  }
  const manifest = {
    report_date:field('report_date'), confirmed_store:store, files_complete:data.has('confirmed'),
    current:period('current'), ...(data.has('compare') ? {prior:period('prior')} : {}),
    ...(data.has('compare') && field('comparison_date') ? {comparison_date:field('comparison_date')} : {}),
  };
  if (!manifest.files_complete) throw new Error('请确认店铺和原表范围。');
  if (count > 20 || bytes >= 32 * 1024 * 1024) throw new Error('每次最多 20 份文件，表单总大小须在 32 MiB 以内。');
  upload.set('manifest', JSON.stringify(manifest));
  return upload;
}

import {apiFetch, csrfValue} from '../../api/http.js';
import {RAPIDO_BRAND_ID, RAPIDO_APPLICATION_ID, RAPIDO_EXECUTION_CONTRACT, RAPIDO_SHOP_ID, retentionMessage} from './constants';
import type {
  Activity, ArchivedFile, Confirmation, CouponPacket, CouponReview, Coverage, ExcelOperation, GeneratedProducts,
  Handling, ManualStandard, Preview, PromotionCapture, ReviewResult, StandardVersion, Task,
} from './types';

const base = '/api/p4/v1/rapido';
const integrityError = '文件大小或 SHA-256 校验失败，已停止下载，请联系管理员核对原表。';
export const unknownResult = '暂时无法核实结果，请重新核对原单，勿重复提交。';
export class RapidoReviewError extends Error {
  constructor(message: string, readonly code = '', readonly status = 0) { super(message); }
}
export class RetentionExpiredError extends RapidoReviewError {
  constructor() { super(retentionMessage, 'FILE_RETENTION_EXPIRED', 410); }
}

export function describeError(error: unknown) {
  return error instanceof RapidoReviewError ? error.message : unknownResult;
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array<ArrayBuffer>) {
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
}

export function selectRapidoResult(task: Partial<Task>): ReviewResult | undefined {
  if (task.retention_state === 'DETAIL_PRUNED') return task.summary;
  return task.result ?? task.review_result ?? task.summary;
}

const failures: Record<string, string> = {
  STANDARD_VERSION_CHANGED: '取数期间标准已更新为新版，请按新版重新取数',
  STANDARD_VERSION_CONFLICT: '标准版本已变化，请重新查看最新版本并预览后再确认。',
  STANDARD_ACTIVITY_MISMATCH: '商家活动名称或类型已变化，请刷新列表并核对本场标准。',
  STANDARD_UNAVAILABLE: '当前标准明细不可用，请核对本场最新版本。',
  CAPTURE_PENDING: '原单仍在核对采集回执，请联系管理员核实，勿重复提交。',
  ARCHIVE_UNCONFIRMED: '归档结果待核实，请先查询原单，勿重复提交。',
  COUPON_REVIEW_INCOMPLETE: '请逐张确认通过或有问题，再确认定稿。',
  TASK_ALREADY_FINALIZED: '此任务已定稿，请重新核对原单。',
  CANCEL_FORBIDDEN: '此任务已开始采集，不能取消，请继续原单。',
  REVISION_CONFLICT: '其他窗口已更新记录，请重新核对原单后再操作。',
  IDEMPOTENCY_CONFLICT: '提交内容与原单不符，请先核对原单。',
};
async function checked(response: Response) {
  if (response.ok && response.status !== 202) return response;
  const body = await response.json().catch(() => null);
  const raw = body?.error?.code ?? body?.detail?.code ?? body?.code ?? body?.detail;
  const code = typeof raw === 'string' && /^[A-Z0-9_]{1,100}$/.test(raw) ? raw : '';
  const status = response.status;
  if (status === 410 && code === 'FILE_RETENTION_EXPIRED') throw new RetentionExpiredError();
  const fallback = status === 401 || status === 403 ? '当前账号无权操作，请重新登录并核对应用权限。'
    : status === 413 ? '文件过大，请缩小文件后重新选择。'
    : status === 422 ? '资料未通过校验，请检查表头、必填项和采集范围。'
    : status === 409 ? '原单状态已变化，请重新核对原单。' : unknownResult;
  throw new RapidoReviewError(failures[code] ?? fallback, code, status);
}
export function versionChangedError() {
  return new RapidoReviewError(failures.STANDARD_VERSION_CHANGED + '。原单仍在途，请先联系管理员核实原单状态。',
    'STANDARD_VERSION_CHANGED', 409);
}

function identifier(value?: string) {
  if (typeof value !== 'string' || !/^[\w-]{1,128}$/.test(value)) {
    throw new RapidoReviewError('记录编号不完整，请核对任务和文件归档。');
  }
  return value;
}

async function verifiedBlob(response: Response, size: number, sha256: string, signal?: AbortSignal) {
  const bytes = await response.arrayBuffer();
  if (response.status !== 200 || !bytes.byteLength || bytes.byteLength !== size ||
      await sha256Hex(bytes) !== sha256) throw new RapidoReviewError(integrityError);
  signal?.throwIfAborted();
  return new Blob([bytes], {type: response.headers.get('Content-Type') || 'application/octet-stream'});
}

interface Download {
  brandId: string; fileId: string; expectedSize: number; expectedSha256: string; signal?: AbortSignal;
}
export async function downloadCoreEmployeeFile({brandId, fileId, expectedSize, expectedSha256, signal}: Download) {
  if (brandId !== RAPIDO_BRAND_ID) throw new RapidoReviewError('请核对任务所属品牌。');
  const path = '/files/' + identifier(fileId);
  const grant = await checked(await apiFetch(path + '/access-authorizations', {
    method: 'POST', signal, headers: {'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID()},
    body: JSON.stringify({brand_id: brandId, operation: 'DOWNLOAD', reason: '下载 RAPIDO 复核原表'}),
  }));
  const auth = await grant.json();
  if (auth?.file_id !== fileId) throw new RapidoReviewError('授权与原表不匹配，已停止下载，请重新核对。');
  const query = new URLSearchParams({brand_id: brandId, authorization_id: identifier(auth.authorization_id)});
  const content = await checked(await apiFetch(path + '/content?' + query, {signal}));
  return verifiedBlob(content, expectedSize, expectedSha256, signal);
}

export function saveBlob(blob: Blob, filename: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function validateWorkbook(file: File, limit = 10) {
  if (!/\.xlsx$/i.test(file.name) || !file.size || file.size > limit * 1024 ** 2) {
    throw new RapidoReviewError('请选择非空且不超过 ' + limit + ' MiB 的 .xlsx 文件。');
  }
}

export function rapidoReviewApi(employee: string, signal: AbortSignal) {
  async function request(route: string, body?: object | null, key?: string) {
    signal.throwIfAborted();
    if (!employee) throw new RapidoReviewError('请重新登录后核对原单。');
    const headers = new Headers();
    const write = body !== undefined;
    const multipart = body instanceof FormData;
    if (write) {
      const csrf = csrfValue();
      if (!csrf) throw new RapidoReviewError('登录状态已失效，请重新登录后继续原单。', 'CSRF_REQUIRED');
      headers.set('X-CSRF-Token', csrf);
      if (key) headers.set('Idempotency-Key', key);
      if (!multipart && body) headers.set('Content-Type', 'application/json');
    }
    return checked(await fetch(base + route, {
      method: write ? 'POST' : 'GET', headers, signal, mode: 'same-origin', credentials: 'same-origin',
      redirect: 'error', cache: 'no-store', body: multipart ? body : body ? JSON.stringify(body) : undefined,
    }));
  }
  async function json<T>(route: string, body?: object | null, key?: string): Promise<T> {
    const value = await (await request(route, body, key)).json();
    signal.throwIfAborted();
    return value;
  }
  function validateTask(task: Task, id?: string) {
    if (!task?.state || task.employee_id !== employee || task.brand_id !== RAPIDO_BRAND_ID ||
        task.application_id !== RAPIDO_APPLICATION_ID || (task.shop_id && task.shop_id !== RAPIDO_SHOP_ID) ||
        (id && task.task_id !== id)) throw new RapidoReviewError('原单与当前账号或应用不符，请核对任务。');
    identifier(task.task_id);
    return task;
  }
  const taskPath = (id: string) => '/tasks/' + identifier(id);
  async function getTask(id: string) {
    return validateTask(await json<Task>(taskPath(id)), id);
  }
  function standardVersion(task: Task, ruleId: string): StandardVersion {
    validateTask(task);
    if (task.execution_contract !== RAPIDO_EXECUTION_CONTRACT || task.state !== 'CONFIRMED' ||
        task.operation !== 'promotion_standard' || task.scope?.rule_id !== ruleId || !task.standard_sha256 ||
        !task.coverage || !task.version || !Number.isSafeInteger(task.version)) {
      throw new RapidoReviewError('无法核实本场标准版本，请重新选择活动。');
    }
    return {...task, scope: task.scope, coverage: task.coverage, version: task.version, standard_sha256: task.standard_sha256};
  }
  const couponPath = (id: string) => '/coupons' + taskPath(id);
  async function writeTask(route: string, body: object | null, id?: string, key?: string) {
    const task = validateTask(await json<Task>(route, body, key), id);
    if (task.execution_contract !== RAPIDO_EXECUTION_CONTRACT) throw new RapidoReviewError(unknownResult);
    return task;
  }
  async function listTasks(key?: string) {
    const query = new URLSearchParams();
    if (key) query.set('idempotency_key', key);
    const rows: Task[] = [];
    const seen = new Set<string>();
    for (;;) {
      const page = await json<{items: Task[]; next_cursor?: string}>('/tasks' + (query.size ? '?' + query : ''));
      const cursor = page?.next_cursor;
      if (!Array.isArray(page?.items) || (cursor != null && typeof cursor !== 'string') ||
          (cursor && (seen.has(cursor) || seen.size >= 99))) throw new RapidoReviewError(unknownResult);
      rows.push(...page.items.map(item => validateTask(item)));
      if (!cursor) return rows;
      seen.add(cursor);
      query.set('cursor', cursor);
    }
  }

  return {
    signal, listTasks, getTask,
    handleIssue: (id: string, item_key: string, handling: Handling) =>
      writeTask(taskPath(id) + '/issue-handling', {item_key, ...handling}, id),
    async download(task: Task, file: ArchivedFile) {
      validateTask(task);
      if (task.retention_state === 'DETAIL_PRUNED') throw new RetentionExpiredError();
      if (file.file_id != null) return downloadCoreEmployeeFile({
        brandId: task.brand_id, fileId: file.file_id, expectedSize: file.size, expectedSha256: file.sha256, signal,
      });
      const response = await request(taskPath(task.task_id) + '/files/' + identifier(file.role));
      return verifiedBlob(response, file.size, file.sha256, signal);
    },
    async generate(form: FormData) {
      const data = await json<GeneratedProducts>('/listing-before/generate-products', form);
      const bytes = Uint8Array.from(atob(data.content_base64), ch => ch.charCodeAt(0));
      if (bytes[0] !== 80 || bytes[1] !== 75 || await sha256Hex(bytes) !== data.sha256) {
        throw new RapidoReviewError(integrityError);
      }
      return {count: data.count, issues: data.issues, blob: new Blob([bytes])};
    },
    reviewExcel(operation: ExcelOperation, form: FormData, key: string) {
      const paths = {listing_before: '/listing-before/reviews', listing_after: '/listing-after/reviews', price: '/price/reviews'};
      return writeTask(paths[operation], form, undefined, key);
    },
    createCoupon: (coupon_ids: string[], key: string) => writeTask('/coupons/tasks', {coupon_ids}, undefined, key),
    captureCoupon: (id: string, packet: CouponPacket) => writeTask(couponPath(id) + '/capture', {packet}, id),
    saveReviews: (id: string, expected_revision: number, reviews: CouponReview[], finalize: boolean) =>
      writeTask(couponPath(id) + '/reviews', {expected_revision, reviews, finalize}, id),
    cancelCoupon: (id: string) => writeTask(couponPath(id) + '/cancel', null, id),
    async template(scope: Activity, coverage: Coverage) {
      const blob = await (await request('/promotions/templates', {scope, coverage})).blob();
      if (!(blob.size > 0)) throw new RapidoReviewError('模板为空，请重新下载。');
      return blob;
    },
    previewFile(scope: Activity, coverage: Coverage, file: File) {
      validateWorkbook(file, 2);
      const form = new FormData();
      form.set('scope', JSON.stringify(scope));
      form.set('coverage', coverage);
      form.set('file', file);
      return json<Preview>('/promotions/standards/preview-file', form);
    },
    previewManual: (body: ManualStandard) => json<Preview>('/promotions/standards/preview-manual', body),
    async confirm(body: Confirmation, key: string) {
      const row = await writeTask('/promotions/standards/confirm', body, undefined, key);
      return standardVersion(row, body.scope.rule_id);
    },
    async readStandard(item: StandardVersion) {
      const detail = standardVersion(await getTask(item.task_id), item.scope.rule_id);
      if (detail.standard_sha256 !== item.standard_sha256 || detail.version !== item.version) {
        throw new RapidoReviewError('读取的版本与所选标准不符，请重新核对。');
      }
      return detail;
    },
    async standards(ruleId: string) {
      const page = await json<{items: Task[]}>('/promotions/standards?rule_id=' + identifier(ruleId));
      if (!Array.isArray(page?.items)) {
        throw new RapidoReviewError('无法核实本场标准版本，请重新选择活动。');
      }
      return page.items.map(row => standardVersion(row, ruleId)).sort((a, b) => b.version - a.version);
    },
    preparePromotion: (scope: Activity, key: string) => writeTask('/promotions/reviews/prepare', {scope}, undefined, key),
    capturePromotion: (id: string, capture: PromotionCapture) =>
      writeTask('/promotions/reviews/' + identifier(id) + '/capture', capture, id),
  };
}
export type ReviewApi = ReturnType<typeof rapidoReviewApi>;

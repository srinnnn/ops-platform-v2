import {ApiError, coreRequest} from '../../api/core';
import {apiFetch, csrfValue} from '../../api/http.js';
import {isRitualsScope, RITUALS_BRAND_ID, RITUALS_EXECUTION_CONTRACT, RITUALS_SHOP_ID} from './constants';
import type {ArchivedFile, ConfirmationReview, Pause, ReviewConfig, ReviewDocument, ReviewResult, RitualsTask, Scope} from './types';

export class RitualsReviewError extends Error {
  constructor(message: string, readonly status = 0) {
    super(message);
    this.name = 'RitualsReviewError';
  }
}
export class RetentionExpiredError extends RitualsReviewError {
  constructor() {
    super('文件已过 180 天保留期，无法下载。核验结论摘要仍可查看。', 410);
    this.name = 'RetentionExpiredError';
  }
}

export async function sha256Hex(buffer: ArrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function selectRitualsResult(task: RitualsTask, pruned: boolean): ReviewResult | null {
  const result = task.result;
  const outcome = task.review_outcome ?? task.review_result?.outcome;
  if (!result?.status) return outcome ? {status: outcome, rows: []} : null;
  if (pruned || task.retention_state === 'DETAIL_PRUNED') {
    return {status: result.status, total: result.total, counts: result.counts, rows: []};
  }
  return result;
}

const messages: Record<string, string> = {
  RITUALS_PDF_FORMAT_INVALID: '无法识别 PDF，请检查原件是否完整且未加密。',
  PDF_PAGE_LIMIT_EXCEEDED: '单份 PDF 最多 200 页，请拆分后重新选择。',
  FILE_TOO_LARGE: '文件过大，请缩小 PDF 后重新选择。',
  INVALID_PAGE_RANGE: '请按 1-3,5 的格式填写页码。',
  PAGE_OUT_OF_RANGE: '页码超出原文范围，请核对所选页。',
  IMAGE_PAGE_REVIEW_NOTE_REQUIRED: '请填写无文字页和含图页的人工核对说明。',
  CANDIDATE_COVERAGE_NOT_CONFIRMED: '请逐款确认是否纳入，排除时请填写原因。',
  CANNOT_CANCEL_INFLIGHT_OR_COMPLETED: '任务已在采集或已提交，请查看原单进度。',
  IDEMPOTENCY_CONFLICT: '提交记录与原单不同，请先查询原单。',
};
const invalidResponse = () => new RitualsReviewError('未能核实返回的核价资料，请重新查询原单。');
const base = '/api/p4/v1/rituals/price-audit';
const validId = (id: string) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id);

function pdfForm(files: File[]) {
  const form = new FormData();
  for (const file of files) form.append('files', file);
  return form;
}

export function ritualsReviewApi(scope: Scope, signal?: AbortSignal) {
  if (!scope.employee || scope.brandId !== RITUALS_BRAND_ID) throw invalidResponse();
  const deadline = () => {
    const timeout = AbortSignal.timeout(120_000);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  };

  async function request(path: string, body?: FormData | object, key?: string) {
    const headers = new Headers();
    if (key) headers.set('Idempotency-Key', key);
    if (body) {
      const csrf = csrfValue();
      if (csrf) headers.set('X-CSRF-Token', csrf);
      if (!(body instanceof FormData)) headers.set('Content-Type', 'application/json');
    }
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET', headers, signal: deadline(), credentials: 'same-origin',
      cache: 'no-store', redirect: 'error', body: body instanceof FormData ? body : JSON.stringify(body),
    });
    if (response.status === 401 && !signal?.aborted) window.dispatchEvent(new Event('portal-auth-expired'));
    if (!response.ok || response.status === 202) {
      const details = await response.json().catch(() => null);
      const code = details?.detail;
      const reason = typeof code === 'string' && Object.hasOwn(messages, code) ? messages[code]
        : [401, 403].includes(response.status) ? '请重新登录并核对核价权限。'
        : response.status === 422 && path.endsWith('/captures') ? '采集资料未通过核验，请核对原单的店铺、款号和价格。'
        : response.status === 422 ? '资料未通过校验，请核对页码、款号和金额。'
        : '核价服务暂时无法确认结果，请稍后查询原单。';
      throw new RitualsReviewError(reason, response.status);
    }
    return response;
  }

  function checkedTask(task: RitualsTask, id?: string, summary = false) {
    if (!task || !validId(task.task_id) || (id && task.task_id !== id) || typeof task.state !== 'string' ||
        ((!summary || task.employee_id !== undefined) && task.employee_id !== scope.employee) ||
        ((!summary || task.brand_id !== undefined || task.application_id !== undefined) &&
          !isRitualsScope(task.brand_id ?? '', task.application_id ?? '')) ||
        (task.shop_id !== undefined && task.shop_id !== RITUALS_SHOP_ID)) throw invalidResponse();
    return task;
  }

  async function taskRequest(id: string, action = '', body?: object) {
    if (!validId(id)) throw invalidResponse();
    const data = await (await request('/tasks/' + encodeURIComponent(id) + action, body)).json();
    return checkedTask(data?.task, id);
  }

  return {
    async getConfig(): Promise<ReviewConfig> {
      const config = await (await request('/config')).json();
      const shops = config?.channel_shops;
      if (!shops || !isRitualsScope(config.brand_id, config.application_id) ||
          config.shop_id !== RITUALS_SHOP_ID || config.execution_contract !== RITUALS_EXECUTION_CONTRACT ||
          typeof shops.mini_program !== 'string' || !/^\d{1,64}$/.test(shops.mini_program) ||
          typeof shops.wechat_shop !== 'string' || !/^wx[a-f0-9]{16}$/.test(shops.wechat_shop))
        throw new RitualsReviewError('无法核实双渠道店铺配置，请联系管理员核对原单。');
      return {...config, channel_shops: {mini_program: shops.mini_program, wechat_shop: shops.wechat_shop}};
    },
    async inspectPdfs(files: File[], ranges: string[]): Promise<ReviewDocument[]> {
      const form = pdfForm(files);
      const entries = ranges.map((range, i) => [String(i), range.trim()]).filter(([, range]) => range);
      form.append('page_ranges', JSON.stringify(Object.fromEntries(entries)));
      const {documents} = await (await request('/pdf-inspections', form)).json();
      if (!Array.isArray(documents) || documents.length !== files.length) throw invalidResponse();
      for (const [i, doc] of documents.entries()) {
        if (!doc?.selected_pages?.length || !Array.isArray(doc.page_reviews) || !Array.isArray(doc.candidates) ||
            doc.sha256 !== await sha256Hex(await files[i].arrayBuffer())) {
          throw new RitualsReviewError('解析结果与所选 PDF 不符，请重新选择原件。');
        }
      }
      return documents;
    },
    async renderPdfPage(file: File, page: number) {
      const form = new FormData();
      form.append('file', file);
      form.append('page', String(page));
      const blob = await (await request('/pdf-page-render', form)).blob();
      if (!blob.size || blob.type !== 'image/png') throw new RitualsReviewError('原图不可用，请重新查看此页。');
      return blob;
    },
    async createPreparation(files: File[], review: ConfirmationReview, key: string) {
      const form = pdfForm(files);
      form.append('review', JSON.stringify(review));
      const data = await (await request('/preparations', form, key)).json();
      const task = checkedTask(data?.task);
      if (task.execution_contract !== RITUALS_EXECUTION_CONTRACT || task.batch_id !== review.batch_id) throw invalidResponse();
      return task;
    },
    async lookupPreparation(key: string) {
      const data = await (await request('/preparations?' + new URLSearchParams({idempotency_key: key}))).json();
      if (data?.found === false) return null;
      const task = checkedTask(data?.task);
      if (data?.found !== true || task.execution_contract !== RITUALS_EXECUTION_CONTRACT) throw invalidResponse();
      return task;
    },
    async listTasks() {
      const tasks: RitualsTask[] = [];
      const seen = new Set<string>();
      let cursor = '';
      do {
        if (seen.has(cursor) || seen.size >= 100) throw invalidResponse();
        seen.add(cursor);
        const path = '/tasks' + (cursor ? '?' + new URLSearchParams({cursor}) : '');
        const data = await (await request(path)).json();
        if (!Array.isArray(data?.items) || (data.next_cursor != null && typeof data.next_cursor !== 'string')) throw invalidResponse();
        for (const item of data.items) tasks.push(checkedTask(item, undefined, true));
        cursor = data.next_cursor;
      } while (cursor);
      return tasks;
    },
    getTask: (id: string) => taskRequest(id),
    updateCollectionState(id: string, pause?: Pause) {
      return taskRequest(id, '/collection-state', pause ? {
        phase: 'PAUSED', channel: pause.channel, reason: pause.reason, stage: pause.stage,
        issue: pause.issue, retry_at: pause.retryAt,
      } : {phase: 'COLLECTING'});
    },
    cancelTask: (id: string) => taskRequest(id, '/cancel', {}),
    submitCaptures: (id: string, standard: string, captures: unknown[]) =>
      taskRequest(id, '/captures', {standard_sha256: standard, captures}),
    async downloadArchivedFile(file: ArchivedFile) {
      if (!validId(file.file_id) || !Number.isSafeInteger(file.size) || file.size < 0 || !/^[a-f0-9]{64}$/.test(file.sha256))
        throw new RitualsReviewError('归档信息不完整，请联系管理员核对文件。');
      const path = '/files/' + encodeURIComponent(file.file_id);
      try {
        const grant = await coreRequest<{file_id: string; authorization_id: string}>(path + '/access-authorizations', {
          method: 'POST', signal: deadline(), idempotencyKey: crypto.randomUUID(),
          body: {brand_id: scope.brandId, operation: 'DOWNLOAD', reason: '核对上新核价原件与报告'},
        });
        if (grant?.file_id !== file.file_id || !validId(grant.authorization_id)) throw invalidResponse();
        const query = new URLSearchParams({brand_id: scope.brandId, authorization_id: grant.authorization_id});
        const response = await apiFetch(path + '/content?' + query, {signal: deadline()});
        if (response.status === 410) throw new RetentionExpiredError();
        if (response.status !== 200) throw new RitualsReviewError('下载未完成，请核对文件权限后重试。');
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength !== file.size || await sha256Hex(bytes) !== file.sha256)
          throw new RitualsReviewError('文件大小或 SHA-256 与归档不符，已停止保存。请联系管理员核对原件。');
        return bytes;
      } catch (error) {
        if (error instanceof ApiError && error.status === 410) throw new RetentionExpiredError();
        if (error instanceof RitualsReviewError) throw error;
        throw new RitualsReviewError('无法下载文件，请核对网络和文件下载权限。');
      }
    },
  };
}

export type RitualsApi = ReturnType<typeof ritualsReviewApi>;

import {apiFetch, csrfValue} from '../../api/http.js';
import {AAPE_EXECUTION_CONTRACT, isAapeScope} from './constants';
import type {CaptureMetadata, Inspection, Inventory, Mapping, Result, ReviewConfig, Task} from './types';

const base = '/api/p4/v1/aape/price-verifications';
const integrity = '无法确认文件完整性，已停止下载，请联系管理员核对归档';
export class AapeReviewError extends Error {}
export class MappingRejectedError extends AapeReviewError {}
export class RetentionExpiredError extends AapeReviewError {
  constructor() { super('文件已过 180 天保留期，仍可查看永久核价结论。'); }
}

export async function sha256Hex(buffer: ArrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('');
}

export function selectAapeResult(row: Partial<Task>, pruned: boolean): Result | undefined {
  const direct = row.verification_result ? row : undefined;
  const candidates = pruned ? [row.summary, direct, row.result, row.review_result]
    : [row.result, row.review_result, row.summary, direct];
  const data = candidates.find(value => value?.verification_result || value?.outcome);
  if (!data) return;
  const {verification_result, outcome, input_rows, catalog_products, catalog_skus,
    compared_skus, matched_skus, different_skus, issues} = data;
  return {verification_result: verification_result ?? outcome, input_rows, catalog_products, catalog_skus,
    compared_skus, matched_skus, different_skus, issues,
    ...(!pruned && {differences_preview: row.differences_preview ?? data.differences_preview,
      exceptions_preview: row.exceptions_preview ?? data.exceptions_preview})};
}

export function fileMeta(row: Task, kind: 'original' | 'report') {
  const direct = kind === 'original' ? row.original_file : row.result_file;
  const archive = kind === 'original' ? row.file_archive?.inputs : row.file_archive?.outputs;
  const archived = archive?.files?.[0];
  if (direct?.file_id == null && archived?.file_id != null) return archived;
  return direct ?? archived;
}

function validateFileId(id: string) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
    throw new AapeReviewError('档案编号无效，请联系管理员核对归档。');
  }
  return id;
}

async function checked(response: Response) {
  if (response.ok && response.status !== 202) return response;
  const body = await response.json().catch(() => null);
  const code = body?.error?.code ?? body?.detail?.code ?? body?.detail ?? body?.code;
  if (response.status === 410 && code === 'FILE_RETENTION_EXPIRED') throw new RetentionExpiredError();
  if (response.status === 401 || response.status === 403) throw new AapeReviewError('请重新登录并核对店铺和应用权限。');
  if (response.status === 413) throw new AapeReviewError('文件超出大小限制，请核对文件。');
  if (response.status === 422 && ['AAPE_PRICE_FORMULA', 'AAPE_INVALID_PRICE', 'AAPE_TARGET_REQUIRED', 'AAPE_SHEET_NOT_FOUND',
      'AAPE_INVALID_FIELD_MAPPING'].includes(code)) {
    throw new MappingRejectedError('未建单，请核对工作表和列，确保目标价为金额且不含公式。');
  }
  if (response.status === 422) throw new AapeReviewError('请核对文件格式和字段映射，目标价应为金额，不能使用公式。');
  if (code === 'AAPE_INVENTORY_CHANGED') throw new AapeReviewError('盘点与导出不一致，请联系管理员核对原单。');
  throw new AapeReviewError('无法确认请求结果，请先核对原单，勿重复提交。');
}

export async function loadConfig(brandId: string, signal: AbortSignal): Promise<ReviewConfig> {
  const response = await checked(await fetch(base + '/config', {
    signal, cache: 'no-store', credentials: 'same-origin', redirect: 'error',
  }));
  const config: ReviewConfig = await response.json();
  if (!brandId || config?.brand_id !== brandId || !isAapeScope(config.application_id) ||
      config.execution_contract !== AAPE_EXECUTION_CONTRACT || config.read_only !== true ||
      typeof config.shop_id !== 'string' || !/^[1-9][0-9]*$/.test(config.shop_id) ||
      typeof config.store_name !== 'string' || !config.store_name.trim()) {
    throw new AapeReviewError('店铺配置与当前应用不符，请联系管理员核对品牌和店铺。');
  }
  return config;
}

type Phase = {phase: 'CANCELLED' | 'EXPORT_SUBMITTING'} |
  {phase: 'EXPORT_SUBMITTED'; export_task_id: string; export_file_name: string; export_created_at: string};

export function aapeReviewApi(scope: ReviewConfig, signal: AbortSignal) {
  const {brand_id, application_id, shop_id} = scope;
  const query = new URLSearchParams({brand_id, application_id, shop_id});
  const path = (id: string) => '/tasks/' + validateFileId(id);
  function validateTask(row: Task, expectedId?: string) {
    if (!row || !row.task_id || !row.state || row.brand_id !== brand_id || row.application_id !== application_id ||
        row.shop_id !== shop_id || expectedId && expectedId !== row.task_id) {
      throw new AapeReviewError('核价记录与当前任务不符，请联系管理员核对。');
    }
    validateFileId(row.task_id);
    return row;
  }

  async function request(route: string, body?: FormData | Inventory | Phase, key?: string) {
    const headers = new Headers();
    const form = body instanceof FormData;
    if (body) {
      const csrf = csrfValue();
      if (csrf) headers.set('X-CSRF-Token', csrf);
      if (!form) headers.set('Content-Type', 'application/json');
      if (key) headers.set('Idempotency-Key', key);
    }
    const requestSignal = key ? AbortSignal.any([signal, AbortSignal.timeout(180000)]) : signal;
    const response = await fetch(base + route, {signal: requestSignal, headers, method: body ? 'POST' : 'GET',
      body: form ? body : JSON.stringify(body), cache: 'no-store', credentials: 'same-origin', redirect: 'error'});
    return checked(response);
  }
  function workbook(file: File, mapping?: Mapping) {
    if (!/\.xlsx$/i.test(file.name) || !file.size || file.size > 20 * 1024 * 1024) {
      throw new AapeReviewError('请选择非空、大小不超过 20 MiB 的 .xlsx 原表。');
    }
    const form = new FormData();
    query.forEach((value, key) => form.set(key, value));
    form.set('file', file);
    if (mapping) form.set('mapping', JSON.stringify(mapping));
    return form;
  }
  async function taskRequest(id: string, action = '', body?: Inventory | Phase | FormData) {
    const response = await request(path(id) + action + '?' + query, body);
    return validateTask(await response.json(), id);
  }

  async function download(row: Task, kind: 'original' | 'report') {
    validateTask(row);
    if (row.retention_state === 'DETAIL_PRUNED') throw new RetentionExpiredError();
    const meta = fileMeta(row, kind);
    if (!meta) throw new AapeReviewError(integrity);
    let response: Response;
    if (meta.file_id != null) {
      const fileId = validateFileId(meta.file_id);
      const root = '/files/' + fileId;
      const grant = await checked(await apiFetch(root + '/access-authorizations', {
        signal, method: 'POST', headers: {'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID()},
        body: JSON.stringify({brand_id, operation: 'DOWNLOAD', reason: kind === 'original' ? '下载核价原表' : '下载核价报告'}),
      }));
      const auth = await grant.json();
      if (auth?.file_id !== fileId) throw new AapeReviewError('下载授权与文件不符，请联系管理员。');
      const params = new URLSearchParams({brand_id, authorization_id: validateFileId(auth.authorization_id)});
      response = await checked(await apiFetch(root + '/content?' + params, {signal}));
    } else {
      response = await request(path(row.task_id) + '/' + kind + '?' + query);
    }
    const bytes = await response.arrayBuffer();
    if (response.status !== 200 || !bytes.byteLength || bytes.byteLength !== meta.size ||
        await sha256Hex(bytes) !== meta.sha256) throw new AapeReviewError(integrity);
    signal.throwIfAborted();
    return {blob: new Blob([bytes], {type: meta.mime}), name: meta.name || (kind === 'report' ? 'aape-verification.zip' : 'aape.xlsx')};
  }

  return {
    scope,
    async inspectWorkbook(file: File): Promise<Inspection> {
      const data: Inspection = await (await request('/inspection', workbook(file))).json();
      if (!Array.isArray(data?.sheets) || !data.sheets.length ||
          data.sheets.some(sheet => !sheet?.name || !Array.isArray(sheet.rows) ||
            sheet.rows.some(row => !Number.isInteger(row?.number) || !Array.isArray(row.values))) ||
          data.mapping_confirmation_required !== true || !/^[a-f0-9]{64}$/.test(data.sha256)) {
        throw new AapeReviewError('无法读取原表预览，请检查工作表和表头。');
      }
      return data;
    },
    async createPreparation(file: File, mapping: Mapping, key: string) {
      return validateTask(await (await request('/preparations', workbook(file, mapping), key)).json());
    },
    async lookupPreparation(key: string) {
      const data = await (await request('/preparations?idempotency_key=' + encodeURIComponent(key) + '&' + query)).json();
      if (data?.status !== 'FOUND') throw new AapeReviewError('尚未查到原单，请联系管理员核实建单结果，勿重复创建。');
      return validateTask(data.task);
    },
    async listTasks(): Promise<Task[]> {
      const rows: Task[] = [];
      const seen = new Set<string>();
      const params = new URLSearchParams(query);
      for (;;) {
        const data = await (await request('/tasks?' + params)).json();
        const items: Task[] = data?.items;
        const cursor = data?.next_cursor;
        if (!Array.isArray(items) || cursor != null && (typeof cursor !== 'string' || seen.has(cursor))) {
          throw new AapeReviewError('任务清单不完整，请重新核对原单。');
        }
        rows.push(...items.map(item => validateTask(item)));
        if (!cursor) return rows;
        seen.add(cursor);
        params.set('cursor', cursor);
      }
    },
    getTask: (id: string) => taskRequest(id),
    saveInventory: (id: string, inventory: Inventory) => taskRequest(id, '/inventory', inventory),
    updateExportState: (id: string, state: Phase) => taskRequest(id, '/export-state', state),
    uploadCapture(id: string, blob: Blob, metadata: CaptureMetadata) {
      const form = new FormData();
      form.set('file', blob, metadata.file_name);
      form.set('metadata', JSON.stringify(metadata));
      return taskRequest(id, '/capture', form);
    },
    downloadOriginal: (row: Task) => download(row, 'original'),
    downloadReport: (row: Task) => download(row, 'report'),
  };
}
export type ReviewApi = ReturnType<typeof aapeReviewApi>;

import type { Device, Mapping, Preview, SourceFile, Upload } from './biore-types';
import { ApiError, coreRequest } from './core';
import { csrfValue } from './http.js';

export const bioreBrand = 'f394db42f21dc0b14546113c6bad3224';
export const bioreApp = 'p4-biore-review';
const scope = { brand_id: bioreBrand, application_id: bioreApp, tool: 'biore' };
const invalid = () => new ApiError(200, 'INVALID_RESPONSE');
export const referenceId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,191}$/.test(value);

export interface Standard {
  standard_id: string;
  version: string;
  sha256: string;
  name: string;
  available: boolean;
}
export interface ReviewTask {
  timing?:import('../workspace/TaskTiming').Timing;
  execution_id?: string;
  task_id: string;
  brand_id: string;
  application_id: string;
  employee_id: string;
  state?: string;
  calculation_owner?: 'functions';
  employee_collection?: boolean;
  standard_sha256?: string;
  source?: SourceFile & Partial<Upload>;
  input_manifest_ref?: string | null;
  idempotency_key?: string;
  execution_state?: string;
  review_outcome?: string;
  progress?: { merchant?: string; oms?: string };
  findings?: unknown[];
  archive_state?: string;
}
export function reviewState(task: Pick<ReviewTask, 'execution_state' | 'state'>) {
  return task.execution_state || task.state;
}
function validSource(value: SourceFile | undefined) {
  return (
    value &&
    typeof value.name === 'string' &&
    Number.isSafeInteger(value.size) &&
    value.size > 0 &&
    typeof value.sha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(value.sha256)
  );
}
export function taskOriginal(task: ReviewTask | null): Upload | null {
  const value = task?.source;
  if (!value?.file_id) return null;
  if (
    !validSource(value) ||
    !referenceId(value.file_id) ||
    !Array.isArray(value.sheets) ||
    !value.sheets.every((sheet) => typeof sheet === 'string') ||
    !Array.isArray(value.options)
  )
    throw invalid();
  return value as Upload;
}
function taskRow(value: ReviewTask, employee: string, detail = true) {
  if (
    !value ||
    !referenceId(value.task_id) ||
    value.brand_id !== bioreBrand ||
    value.application_id !== bioreApp ||
    value.employee_id !== employee
  )
    throw invalid();
  if (value.source) {
    if (!validSource(value.source)) throw invalid();
    if (value.source.file_id !== undefined) {
      if (detail) taskOriginal(value);
      else if (!referenceId(value.source.file_id)) throw invalid();
    }
  }
  return value;
}

// Only fixed P4 endpoints and validated task IDs enter this same-origin transport.
async function request(
  path: string,
  query: Record<string, string>,
  signal: AbortSignal,
  write?: { method?: 'POST' | 'PUT'; key?: string; body: unknown },
) {
  const headers = new Headers({ Accept: 'application/json' });
  if (write) {
    headers.set('Content-Type', write.body instanceof Blob ? 'application/octet-stream' : 'application/json');
    if (write.key) headers.set('Idempotency-Key', write.key);
    const csrf = csrfValue();
    if (csrf) headers.set('X-CSRF-Token', csrf);
  }
  const url = '/api/p4/v2/' + path + (Object.keys(query).length ? '?' + new URLSearchParams(query) : '');
  const response = await fetch(url, {
    method: write ? write.method ?? 'POST' : 'GET',
    body: write ? (write.body instanceof Blob ? write.body : JSON.stringify(write.body)) : undefined,
    headers,
    signal: AbortSignal.any([signal, AbortSignal.timeout(write?.body instanceof Blob ? 60000 : 20000)]),
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
  });
  if (response.status === 401 && !signal.aborted)
    window.dispatchEvent(new CustomEvent('portal-auth-expired'));
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    if (write && path.endsWith('/source-review')) {
      if (failure?.outcome === 'UNKNOWN' || failure?.error?.outcome === 'UNKNOWN')
        throw new ApiError(response.status, 'HTTP_' + response.status, '', 'UNKNOWN');
      if (response.status === 409 && failure?.detail?.code === 'BIORE_SOURCE_RECEIPT_CONFLICT')
        throw new BioreSourceRejected('重采数据与此前提交的原件不一致，已保留原件。请重新领取采集单查看待补项目。');
      if (response.status === 413 && failure?.detail === 'FILE_SIZE_LIMIT')
        throw new BioreSourceRejected('采集资料或核对报告过大，未保存。请缩小采集范围后重新提交。');
    }
    if (response.status === 422 && /(?:^inputs|\/preview$|\/original$)/.test(path) && typeof failure?.detail === 'string')
      throw new Error(
        failure.detail === 'INVALID_WORKBOOK'
          ? '无法解析工作簿，请检查文件格式。'
          : failure.detail.slice(0, 360),
      );
    const outcome =
      write && failure?.outcome !== 'NOT_APPLIED' && failure?.error?.outcome !== 'NOT_APPLIED'
        ? 'UNKNOWN'
        : 'NOT_APPLIED';
    throw new ApiError(
      response.status,
      response.status === 403
        ? 'PERMISSION_DENIED'
        : response.status === 401
          ? 'UNAUTHENTICATED'
          : 'HTTP_' + response.status,
      '',
      outcome,
    );
  }
  return response.json();
}
export async function standards(signal: AbortSignal): Promise<Standard[]> {
  const data = await request('standards', scope, signal);
  if (!Array.isArray(data?.items)) throw invalid();
  return data.items
    .filter((row: Standard) => row?.available === true)
    .map((row: Standard) => {
      if (
        !referenceId(row.standard_id) ||
        !referenceId(row.version) ||
        !/^[0-9a-f]{64}$/i.test(row.sha256) ||
        typeof row.name !== 'string'
      )
        throw invalid();
      return row;
    });
}
export async function taskPage(employee: string, signal: AbortSignal, filter: Record<string, string> = {}) {
  const data = await request('tasks', { ...scope, ...filter }, signal);
  if (
    !Array.isArray(data?.items) ||
    !(data.next_cursor === null || (typeof data.next_cursor === 'string' && data.next_cursor.length > 0))
  )
    throw invalid();
  return {
    items: data.items.map((row: ReviewTask) => taskRow(row, employee, false)) as ReviewTask[],
    next: data.next_cursor as string | null,
  };
}
export async function taskDetail(id: string, employee: string, signal: AbortSignal) {
  if (!referenceId(id)) throw invalid();
  const task = taskRow(await request('tasks/' + encodeURIComponent(id), scope, signal), employee);
  if (task.task_id !== id) throw invalid();
  return task;
}
type SourceRow = {entry_id?: string; item_id?: string; sku_id?: string; module?: string; status: string; reason?: string};
export type SourceReport = {request_id?:string; sources:{merchant:string; oms:string}; report:{results:SourceRow[]; gift_rule_results?:SourceRow[]};
  retained_originals?: {source:'merchant'|'oms';item_id?:string}[]};
export async function sourcePacket(task:ReviewTask, signal:AbortSignal) {
  const data = await request('tasks/'+encodeURIComponent(task.task_id)+'/source-review/requests',{},signal,{body:{}});
  if (data?.task_id!==task.task_id || data?.standard_sha256!==task.standard_sha256 ||
      !/^[a-f0-9]{32}$/.test(data.request_id) || !Array.isArray(data.entries)) throw invalid();
  const pending = data.pending_sources;
  if (pending === undefined ? !data.entries.length : !Array.isArray(pending) ||
      new Set(pending).size!==pending.length || !pending.every((v:unknown)=>v==='merchant'||v==='oms') ||
      pending.includes('merchant')!==(data.entries.length>0)) throw invalid();
  return data;
}
export class BioreSourceRejected extends Error {}
export async function sourceReport(task:ReviewTask, signal:AbortSignal, file?:File):Promise<SourceReport|null> {
  const path='tasks/'+encodeURIComponent(task.task_id)+'/source-review';
  if(file && (!file.size || file.size>3*1024*1024)) throw Error('请选择 3 MiB 以内的采集回执。');
  let data;
  try {data=await request(path,{},signal,file?{body:file}:undefined);}
  catch(error){if(!file && error instanceof ApiError && error.status===404)return null;throw error;}
  const rowsValid=(rows:unknown)=>Array.isArray(rows) && rows.every(row=>row && typeof row.status==='string' &&
    [row.reason,row.item_id,row.sku_id,row.module,row.entry_id].every(v=>v===undefined||v===null||typeof v==='string'));
  if(data?.task_id!==task.task_id || data.standard_sha256!==task.standard_sha256 ||
    (data.request_id!==undefined && (typeof data.request_id!=='string' || !/^[a-f0-9]{32}$/.test(data.request_id))) ||
    data.scope!=='seller_price_and_oms_order_gifts' || data.whole_task_complete!==false || data.archive_eligible!==false ||
    data.final_status!=='SOURCE_UNAUTHENTICATED' ||
    typeof data.sources?.merchant!=='string' || typeof data.sources?.oms!=='string' ||
    !rowsValid(data.report?.results) || (data.report.gift_rule_results && !rowsValid(data.report.gift_rule_results)) ||
    (data.retained_originals!==undefined && (!Array.isArray(data.retained_originals) ||
      !data.retained_originals.every((r:{source?:string;item_id?:string}|null)=>r && (r.source==='oms' ||
        (r.source==='merchant' && typeof r.item_id==='string' && /^\d{5,30}$/.test(r.item_id)))))))throw invalid();
  return data;
}
export async function createTask(
  standard: Standard,
  shop: string,
  input: string,
  key: string,
  signal: AbortSignal,
) {
  const { standard_id, version, sha256 } = standard;
  const data = await request('tasks', {}, signal, {
    key,
    body: {
      ...scope,
      shop_id: shop,
      operation: 'review',
      standard: { standard_id, version, sha256 },
      input_manifest_ref: input,
    },
  });
  if (!referenceId(data?.task_id)) throw invalid();
  return data.task_id as string;
}

export async function draftTask(source: SourceFile, key: string, signal: AbortSignal): Promise<string> {
  const data = await request('tasks/drafts', {}, signal, {
    key,
    body: {
      filename: source.name, size: source.size, sha256: source.sha256,
      // The isolated desktop worker uses the existing P4 v2 draft contract before calculation ownership was added.
      ...(import.meta.env.MODE === 'local-biore' ? {} : {calculation_owner:'functions'}),
    },
  });
  if (
    !referenceId(data?.task_id) ||
    data.source?.name !== source.name ||
    data.source.size !== source.size ||
    data.source.sha256 !== source.sha256
  )
    throw invalid();
  return data.task_id;
}

export async function uploadOriginal(id: string, file: File, employee: string, signal: AbortSignal) {
  if (!referenceId(id)) throw invalid();
  const task = taskRow(await request('tasks/' + encodeURIComponent(id) + '/original', {}, signal, {
    method: 'PUT',
    body: file,
  }), employee);
  if (task.task_id !== id || !taskOriginal(task)) throw invalid();
  return task;
}

export async function previewMechanism(
  id: string,
  mapping: Mapping & {
    absent_fields: string[];
    price_tolerance: string;
    stock_remaining: number;
    gift_rule_sources?: { artifact_id: string; sheet: string }[];
    phase_start: string;
    phase_end: string;
    shop_id: string;
  },
  signal: AbortSignal,
): Promise<Preview> {
  if (!referenceId(id)) throw invalid();
  const data = await request('tasks/' + encodeURIComponent(id) + '/preview', {}, signal, { body: mapping });
  if (
    !referenceId(data.input_manifest_ref) ||
    !referenceId(data.standard?.standard_id) ||
    !referenceId(data.standard?.version) ||
    !/^[a-f0-9]{64}$/.test(data.standard?.sha256) ||
    !Array.isArray(data.entries) ||
    !Array.isArray(data.gift_rules) ||
    !Array.isArray(data.warnings)
  )
    throw invalid();
  return data;
}

export async function reviewDevice(signal: AbortSignal): Promise<Device> {
  const data = await request('device', scope, signal);
  if (!['READY', 'OFFLINE', 'UNAVAILABLE'].includes(data.state) || typeof data.message !== 'string')
    throw invalid();
  return data;
}

export async function confirmReview(id: string, input: string, employee: string, signal: AbortSignal) {
  if (!referenceId(id) || !referenceId(input)) throw invalid();
  const task = taskRow(await request('tasks/' + encodeURIComponent(id) + '/confirmation', {}, signal, {
    method: 'PUT',
    body: { input_manifest_ref: input },
  }), employee);
  if (task.task_id !== id || task.input_manifest_ref !== input) throw invalid();
  return task;
}

export async function bindTask(id: string, signal: AbortSignal) {
  if (!referenceId(id)) throw invalid();
  const makeBinding = () =>
    coreRequest<{ binding_id: string; revision: number; expires_at: string }>(
      '/service-task-bindings/' + encodeURIComponent(id),
      {
        method: 'PUT',
        signal,
        body: { module_id: 'P4', brand_id: bioreBrand, application_id: bioreApp },
      },
    );
  const binding = await makeBinding().catch(async (error: unknown) => {
    if (signal.aborted || !(error instanceof ApiError) || error.status !== 404) throw error;
    // A draft can be durable even when its first task-intent request did not reach Core.
    await registerTaskIntent(id, signal);
    return makeBinding();
  });
  if (
    !referenceId(binding?.binding_id) ||
    !Number.isSafeInteger(binding.revision) ||
    !(Date.parse(binding.expires_at) > Date.now())
  )
    throw invalid();
  return Date.parse(binding.expires_at);
}

export async function scheduleReview(id:string,dueAt:string,signal:AbortSignal) {
  if(!referenceId(id)||!Number.isFinite(Date.parse(dueAt)))throw invalid();
  await request('tasks/'+encodeURIComponent(id)+'/schedule',{},signal,{key:id,body:{due_at:dueAt}});
}

export async function dispatchTask(id: string, signal: AbortSignal) {
  if (!referenceId(id)) throw invalid();
  await request('tasks/' + encodeURIComponent(id) + '/dispatch', {}, signal, { key: id, body: {} });
}

async function registerTaskIntent(id: string, signal: AbortSignal) {
  if (!referenceId(id)) throw invalid();
  await request('tasks/' + encodeURIComponent(id) + '/intent', {}, signal, { key: id, body: {} });
}

export async function bindAndDispatch(id: string, signal: AbortSignal, assertCanWrite: () => void) {
  assertCanWrite();
  await registerTaskIntent(id, signal);
  assertCanWrite();
  await bindTask(id, signal);
  assertCanWrite();
  await dispatchTask(id, signal);
}

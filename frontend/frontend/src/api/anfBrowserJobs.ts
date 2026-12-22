import {anfApplication, requestAnf, type AnfScope, type AnfTask, type AnfPreview} from './anfReview';
import {checkBrowserPreview, readBrowserReview, type BrowserComparison} from './anfBrowserComparison';
import {ApiError} from './core';

const shops = {
  ANF: {brand_id: 'e4df136a99874a164cf5910e8f8921c9', shop_id: 'ANF0S01'},
  HCO: {brand_id: 'ac21743329a6a4f80f7be4438c19c5ef', shop_id: 'HCO0S01'},
};
type Brand = keyof typeof shops;
const runningStages = ['CHECK_LOGIN','LOGIN_REQUIRED','SHOP','ACTIVITY','READ','VERIFY'] as const;
type InactiveStatus = 'QUEUED'|'COMPLETED'|'FAILED'|'CANCELLED';
type Binding = {preparation_id: string; preview_sha256: string; activity_id: string};
export type Job = Binding & {
  execution_id?: string; scheduled_for?: string;
  brand: Brand; task_name: string; status: 'RUNNING'|InactiveStatus;
  stage: typeof runningStages[number]|InactiveStatus; claim_id?: string; read: number; total: number; result?: BrowserComparison;
};

function path(brand: Brand) {
  const {brand_id, shop_id} = shops[brand];
  return 'anf/browser-comparisons?' + new URLSearchParams({brand_id, application_id: anfApplication, shop_id});
}

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new ApiError(200, 'INVALID_RESPONSE');
}
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const text = (s: unknown): s is string =>
  typeof s === 'string' && !!s.trim() && !/[\u0000-\u001f\u007f]/.test(s);
const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const codes = (items: unknown): items is string[] => Array.isArray(items) &&
  items.every(text) && new Set(items).size === items.length;

function readResult(raw: unknown, job: Binding & {total: number}): BrowserComparison {
  requireValid(record(raw) && raw.official === false && raw.label_status === 'NOT_CHECKED' &&
    raw.activity_id === job.activity_id && raw.preview_sha256 === job.preview_sha256 &&
    raw.total === job.total && job.total > 0 && Array.isArray(raw.sheets) && raw.sheets.length > 0);
  const sheets = raw.sheets.map((row: unknown) => {
    requireValid(record(row));
    const {sheet_name, file_unique_count, matched_count, backend_unique_count,
      missing_in_activity, extra_in_activity} = row;
    requireValid(text(sheet_name) && count(file_unique_count) && count(matched_count) &&
      count(backend_unique_count) && backend_unique_count <= job.total && row.backend_record_count === job.total &&
      codes(missing_in_activity) && codes(extra_in_activity) &&
      matched_count + missing_in_activity.length === file_unique_count &&
      matched_count + extra_in_activity.length === backend_unique_count &&
      new Set([...missing_in_activity, ...extra_in_activity]).size === missing_in_activity.length + extra_in_activity.length);
    const status = missing_in_activity.length || extra_in_activity.length ? 'MISMATCH' as const : 'MATCH' as const;
    requireValid(row.status === status);
    return {sheet_name, status, file_unique_count, matched_count, backend_unique_count, missing_in_activity, extra_in_activity};
  });
  requireValid(new Set(sheets.map(s => s.sheet_name)).size === sheets.length &&
    sheets.every(s => s.backend_unique_count === sheets[0].backend_unique_count));
  const result: BrowserComparison = {sheets, total: job.total};
  if (raw.review !== undefined) {
    requireValid(sheets[0].backend_unique_count === job.total);
    result.review = readBrowserReview(raw.review, job.activity_id, job.total, sheets);
  }
  return result;
}

function readJob(value: unknown, brand: Brand, binding?: Binding, summary = false): Job {
  requireValid(record(value) && value.brand === brand);
  const {activity_id, preparation_id, preview_sha256, task_name, status, stage, read, total} = value;
  requireValid(text(activity_id) && /^P[0-9]{1,79}$/.test(activity_id) &&
    text(preparation_id) && /^[\w-]{1,128}$/.test(preparation_id) &&
    text(preview_sha256) && /^[a-f0-9]{64}$/.test(preview_sha256) && text(task_name) &&
    count(read) && count(total) && read <= total && total <= 100000 && (status !== 'QUEUED' || total === 0) &&
    (status === 'QUEUED' || status === 'RUNNING' || status === 'COMPLETED' || status === 'FAILED' || status === 'CANCELLED') &&
    (status === 'RUNNING' ? runningStages.some(item => item === stage) : stage === status));
  if (binding) requireValid(preparation_id === binding.preparation_id &&
    activity_id === binding.activity_id && preview_sha256 === binding.preview_sha256);
  const job: Job = {brand, preparation_id, activity_id, preview_sha256, task_name, status, read, total, stage: stage as Job['stage']};
  if (value.execution_id !== undefined) {
    requireValid(text(value.execution_id) && /^[a-zA-Z0-9_-]{1,160}$/.test(value.execution_id));
    job.execution_id = value.execution_id;
  }
  if (value.scheduled_for !== undefined) {
    requireValid(job.execution_id && text(value.scheduled_for) && Number.isFinite(Date.parse(value.scheduled_for)));
    job.scheduled_for = value.scheduled_for;
  }
  if (status === 'COMPLETED') {
    requireValid(total > 0 && read === total);
    if (!summary || value.result != null) job.result = readResult(value.result, job);
  } else requireValid(value.result == null);
  return job;
}

async function read(brand: Brand, signal: AbortSignal, id?: string, claim?: unknown) {
  const headers = new Headers({Accept: 'application/json', 'X-Anf-Job': id ? 'get' : 'list'});
  if (id) headers.set('X-Anf-Preparation', id);
  if (claim !== undefined) {
    requireValid(id && text(claim) && /^[a-f0-9]{32}$/.test(claim));
    headers.set('X-Anf-Claim', claim);
  }
  const response = await fetch('/api/p4/v1/' + path(brand), {headers, method: 'GET',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), credentials: 'same-origin', cache: 'no-store', redirect: 'error'});
  signal.throwIfAborted();
  if (response.status === 401) window.dispatchEvent(new CustomEvent('portal-auth-expired'));
  if (response.status === 404 && id) {
    const error = await response.json().catch(() => null);
    if (record(error) && error.detail === 'BROWSER_JOB_NOT_FOUND') throw new ApiError(404, error.detail);
  }
  if (!response.ok) throw new ApiError(response.status, 'JOB_READ_FAILED');
  const data: unknown = await response.json();
  signal.throwIfAborted();
  return data;
}

export async function browserRegistration(
  scope: {brand_id: string; task_id: string; execution_id: string}, signal: AbortSignal
): Promise<'registered'|'missing'|'unknown'> {
  const brand = (Object.keys(shops) as Brand[]).find(key => shops[key].brand_id === scope.brand_id);
  requireValid(brand && /^[\w-]{1,128}$/.test(scope.task_id) && /^[\w-]{1,160}$/.test(scope.execution_id));
  try {
    const job = readJob(await read(brand, signal, scope.task_id), brand);
    requireValid(job.preparation_id === scope.task_id && job.execution_id === scope.execution_id);
    // The plugin may have moved on since the platform returned its queue row.
    return job.status === 'QUEUED' ? 'registered' : 'unknown';
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ApiError && error.status === 404 && error.code === 'BROWSER_JOB_NOT_FOUND') return 'missing';
    throw error;
  }
}

export async function listJobs(brand: Brand, signal: AbortSignal): Promise<Job[]> {
  const data = await read(brand, signal);
  requireValid(record(data) && Array.isArray(data.jobs));
  return data.jobs.map(item => readJob(item, brand, undefined, true));
}

export async function jobRequest(brand: Brand, op: 'get'|'claim'|'progress'|'finish'|'fail'|'cancel'|'resume',
  body: Binding & {[key: string]: unknown}, signal: AbortSignal): Promise<Job> {
  const {preparation_id, preview_sha256, activity_id} = body;
  const payload = op === 'cancel' || op === 'resume' ? {preparation_id, preview_sha256, activity_id} : body;
  const data = op === 'get' ? await read(brand, signal, body.preparation_id, body.claim_id) :
    await requestAnf(path(brand), signal, {method: 'POST', headers: {'X-Anf-Job': op, 'Content-Type': 'application/json'},
      body: JSON.stringify(payload)});
  signal.throwIfAborted();
  const job = readJob(data, brand, body);
  if (op === 'cancel') requireValid(job.status === 'CANCELLED');
  if (op === 'resume') requireValid(job.status === 'QUEUED');
  if (op === 'claim') {
    requireValid(record(data) && data.claim_id === body.claim_id && text(data.claim_id) && /^[a-f0-9]{32}$/.test(data.claim_id) && job.status === 'RUNNING');
    job.claim_id = data.claim_id;
  }
  return job;
}

export async function createJob(scope: AnfScope, preview: AnfPreview, activityId: string, taskName: string,
  signal: AbortSignal): Promise<Job> {
  const brand = preview.scope.brand;
  const body = {...checkBrowserPreview(scope, preview, activityId), activity_id: activityId, task_name: taskName};
  requireValid(shops[brand].brand_id === scope.brand_id && shops[brand].shop_id === scope.shop_id);
  const data = await requestAnf(path(brand), signal, {method: 'POST',
    headers: {'X-Anf-Job': 'create', 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  signal.throwIfAborted();
  const job = readJob(data, brand, body);
  requireValid(job.task_name === taskName);
  return job;
}

export async function registerBrowserStart(scope: AnfScope, task: AnfTask, taskName: string, signal: AbortSignal): Promise<void> {
  const {brand, task_id, execution_id, parameters} = task;
  requireValid(task.execution_device === 'browser' && execution_id && task.employee_id === scope.employee_id &&
    task.brand_id === scope.brand_id && task.shop_id === scope.shop_id && task.application_id === scope.application_id &&
    shops[brand]?.brand_id === scope.brand_id && shops[brand].shop_id === scope.shop_id);
  const reply = await requestAnf(path(brand), signal, {method:'POST',
    headers:{'X-Anf-Job':'register','Content-Type':'application/json'},
    body:JSON.stringify({preparation_id:task_id,execution_id,task_name:taskName})});
  const job = readJob(reply,brand);
  requireValid(job.execution_id === execution_id && job.preparation_id === task_id &&
    job.activity_id === parameters.activity_id && job.task_name === taskName);
  window.dispatchEvent(new Event('portal-anf-registered'));
}

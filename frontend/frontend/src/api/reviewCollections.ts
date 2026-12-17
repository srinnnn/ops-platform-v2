import {ApiError, coreRequest, type CorePage} from './core';
import {readReviewInput,readReviewExecutionSource,type ReviewInput,type ReviewExecutionSource} from './reviewTrace';
import {readReviewAuditTrace,type ReviewAuditTrace} from './reviewAuditTrace';

export const reviewApplication = 'p4-anf-hco-review';
const brands = new Set(['e4df136a99874a164cf5910e8f8921c9', 'ac21743329a6a4f80f7be4438c19c5ef']);
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const integer = (value: unknown, minimum: number): value is number => Number.isSafeInteger(value) && (value as number) >= minimum;
const invalid = () => new ApiError(200, 'INVALID_RESPONSE');

import {validProjection, type DateBasis} from './managementCoverage';

export type ReviewCollectionScope = {
  actorId: string; brandId: string; view: 'employee' | 'admin'; employeeId?: string;
};
type ArchivePhase = {state: 'NOT_STAGED' | 'PENDING' | 'VERIFIED'; files: {file_id: string}[]};
type Archive = {state?: 'PENDING' | 'VERIFIED'; inputs?: ArchivePhase; output?: ArchivePhase};
export type CollectionFacts = {
  source_state: 'AVAILABLE'; schema_version: 1;
  state: 'NOT_STARTED' | 'RUNNING' | 'WAITING_LOGIN' | 'COMPLETED' | 'INCOMPLETE' | 'FAILED' | 'UNKNOWN';
  phase: 'WORKBOOK' | 'PRODUCTS' | 'ACTIVITIES' | 'ARCHIVE';
  updated_at: string; started_at: string | null; finished_at: string | null;
  source: 'DATA_QUERY' | 'PAGE'; error_code: string | null;
  products: {records: number | null; total: number | null; pages: number | null; complete: boolean | null};
  activities: {records: number | null; total: number | null; details_read: number | null; details_total: number | null; details_failed?:number|null; complete: boolean | null};
};
type CollectionStatus = CollectionFacts | {source_state: 'NOT_CONNECTED' | 'UNAVAILABLE'; state: 'UNKNOWN'};
export type ReviewDifference = {total: number | null; items: string[]; truncated: boolean};
export type ReviewDuplicates = {total: number | null; items: {code: string; count: number}[]; truncated: boolean};
export type ReviewProductSheet = {
  sheet_name: string; status: 'MATCH' | 'MISMATCH' | 'UNKNOWN';
  file_product_rows: number | null; file_unique_count: number | null; backend_record_count: number | null;
  backend_unique_count: number | null; matched_count: number | null; file_duplicate_count: number | null; backend_duplicate_count: number | null;
  missing_in_activity: ReviewDifference; extra_in_activity: ReviewDifference;
  file_duplicates: ReviewDuplicates; backend_duplicates: ReviewDuplicates;
  stage: null | {baseline_sheet: string; baseline_product_rows: number | null; baseline_unique_count: number | null; added_count: number | null};
};
export type ReviewResultFacts = {
  source_state: 'AVAILABLE'; schema_version: 1; review_id: string; complete: boolean; outcome: 'PASS' | 'FAIL' | 'UNKNOWN';
  products: {status: 'MATCH' | 'MISMATCH' | 'UNKNOWN'; complete: boolean; sheets_total: number | null; truncated: boolean; sheets: ReviewProductSheet[]};
  labels: {status: 'CLEAR' | 'CONFLICT' | 'UNKNOWN'; complete: boolean; conflicts_total: number | null; observed_conflicts: number; truncated: boolean;
    conflicts: {activity_ids: [string, string]; label: string; overlap_start: string; overlap_end: string;
      activities: {activity_id: string; name: string; start: string; end: string}[]}[]};
};
export type ReviewResultStatus = ReviewResultFacts | {source_state: 'NOT_CONNECTED' | 'UNAVAILABLE'; outcome: 'UNKNOWN'};
const startStatuses = ['MANUAL','AUTO','AUTHORIZED','STORE_BUSY','EXPIRED','UNAVAILABLE'] as const;
export type Recovery={device_suffix:string;store_held:boolean;recovery_mode:'AUTO'|'MANUAL'|'NONE';recovery_seconds?:number;state?:string};
export function validRecovery(value:unknown):value is Recovery {
  const r=value as Recovery;
  return !!r && typeof r.device_suffix==='string' && /^(?:[a-zA-Z0-9_.:-]{6})?$/.test(r.device_suffix) &&
  typeof r.store_held==='boolean' && ['AUTO','MANUAL','NONE'].includes(r.recovery_mode) &&
  (r.state===undefined||typeof r.state==='string') && (r.recovery_seconds===undefined ||
    typeof r.recovery_seconds==='number' && Number.isFinite(r.recovery_seconds) && r.recovery_seconds>=0);
}
export type ReviewCollection = {
  execution_device?: 'browser';
  recovery?:Recovery;
  start_status?: typeof startStatuses[number];
  task_id: string; employee_id: string; brand_id: string; application_id: typeof reviewApplication;
  module_id: 'P4'; revision: number; state: string; review_outcome: 'PASS' | 'FAIL' | 'UNKNOWN';
  task_created_at?:string;
  collection_source_mode?: 'SIT_SYNTHETIC_ACCEPTANCE';
  collection: CollectionStatus;
  review_result: ReviewResultStatus;
  review_input?:ReviewInput;execution_source?:ReviewExecutionSource;
  shop_id?: string; execution_id?: string; progress_revision?: number; standard_sha256?: string; file_archive?: Archive;
  employee_name?:string;
  trace?:ReviewAuditTrace;
  schedule_id?:string; scheduled_for?:string; schedule_status?:'SCHEDULED'|'DISPATCHED'|'CANCELLED'|'BLOCKED';
};

function timestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  return Boolean(parts && Number.isFinite(Date.parse(value)) && Number.isFinite(Date.parse(parts[1])) &&
    new Date(parts[1]).toISOString().slice(0,10) === parts[1] && Number(parts[2]) < 24 && Number(parts[3]) < 60 &&
    Number(parts[4]) < 60 && Number(parts[5] ?? 0) < 24 && Number(parts[6] ?? 0) < 60);
}
function reviewResult(value: unknown, outcome: unknown): ReviewResultStatus {
  if (value === undefined) return {source_state: 'NOT_CONNECTED', outcome: 'UNKNOWN'};
  if (!record(value)) throw invalid();
  if (value.source_state === 'NOT_CONNECTED' || value.source_state === 'UNAVAILABLE') {
    if (value.outcome !== 'UNKNOWN' || outcome !== 'UNKNOWN') throw invalid();
    return {source_state: value.source_state, outcome: 'UNKNOWN'};
  }
  const text = (raw: unknown, maximum: number, empty = false): raw is string =>
    typeof raw === 'string' && (empty || raw.length > 0) && Array.from(raw).length <= maximum;
  function number(raw: unknown): number | null {
    if (raw !== null && !integer(raw, 0)) throw invalid();
    return raw as number | null;
  }
  function boolean(raw: unknown): boolean { if (typeof raw !== 'boolean') throw invalid(); return raw; }
  function rows(raw: unknown, maximum: number): unknown[] { if (!Array.isArray(raw) || raw.length > maximum) throw invalid(); return raw; }
  function truncation(raw: unknown, total: number | null, shown: number) {
    const result = boolean(raw);
    if (total !== null && (total < shown || result !== (total > shown))) throw invalid();
    return result;
  }
  function difference(raw: unknown): ReviewDifference {
    if (!record(raw)) throw invalid();
    const total = number(raw.total), items = rows(raw.items, 10).map(item => { if (!text(item, 128)) throw invalid(); return item; });
    return {total, items, truncated: truncation(raw.truncated, total, items.length)};
  }
  function duplicates(raw: unknown): ReviewDuplicates {
    if (!record(raw)) throw invalid();
    const total = number(raw.total), items = rows(raw.items, 10).map(item => {
      if (!record(item) || !text(item.code, 128) || !integer(item.count, 2)) throw invalid();
      return {code: item.code, count: item.count};
    });
    return {total, items, truncated: truncation(raw.truncated, total, items.length)};
  }
  function sheet(raw: unknown): ReviewProductSheet {
    if (!record(raw) || !text(raw.sheet_name, 128) || !['MATCH', 'MISMATCH', 'UNKNOWN'].includes(raw.status as string)) throw invalid();
    const result: ReviewProductSheet = {sheet_name: raw.sheet_name, status: raw.status as ReviewProductSheet['status'],
      file_product_rows: number(raw.file_product_rows), file_unique_count: number(raw.file_unique_count),
      backend_record_count: number(raw.backend_record_count), backend_unique_count: number(raw.backend_unique_count),
      matched_count: number(raw.matched_count), file_duplicate_count: number(raw.file_duplicate_count), backend_duplicate_count: number(raw.backend_duplicate_count),
      missing_in_activity: difference(raw.missing_in_activity), extra_in_activity: difference(raw.extra_in_activity),
      file_duplicates: duplicates(raw.file_duplicates), backend_duplicates: duplicates(raw.backend_duplicates), stage: null};
    if (raw.stage !== null) {
      if (!record(raw.stage) || !text(raw.stage.baseline_sheet, 128)) throw invalid();
      result.stage = {baseline_sheet: raw.stage.baseline_sheet, baseline_product_rows: number(raw.stage.baseline_product_rows),
        baseline_unique_count: number(raw.stage.baseline_unique_count), added_count: number(raw.stage.added_count)};
    }
    const {file_product_rows: a, file_unique_count: b, backend_record_count: c, backend_unique_count: d,
      matched_count: e, file_duplicate_count: f, backend_duplicate_count: g} = result;
    const missing = result.missing_in_activity.total, extra = result.extra_in_activity.total;
    for (const [items, count, unique] of [[result.file_duplicates,f,b],[result.backend_duplicates,g,d]] as const) {
      if (items.total !== null && unique !== null && items.total > unique) throw invalid();
      const observed = items.items.reduce((total,item)=>total+item.count-1,0);
      if (count !== null && (observed > count || items.total !== null && !items.truncated && observed !== count)) throw invalid();
    }
    if (result.stage) {
      const {baseline_product_rows: rows,baseline_unique_count: unique,added_count: added}=result.stage;
      if (rows !== null && unique !== null && unique > rows || b !== null && unique !== null && added !== null && b !== unique+added) throw invalid();
    }
    if (a !== null && b !== null && c !== null && d !== null && e !== null && f !== null && g !== null && missing !== null && extra !== null &&
        (b > a || d > c || e > Math.min(b,d) || f !== a-b || g !== c-d || missing !== b-e || extra !== d-e ||
          result.status !== (missing || extra ? 'MISMATCH' : 'MATCH'))) throw invalid();
    return result;
  }
  function timePair(start: unknown, end: unknown): {start: string; end: string} {
    if (!timestamp(start) || !timestamp(end) || Date.parse(start) > Date.parse(end)) throw invalid();
    return {start, end};
  }
  if (value.source_state !== 'AVAILABLE' || value.schema_version !== 1 || !id(value.review_id) || typeof value.complete !== 'boolean' ||
      !record(value.products) || !record(value.labels)) throw invalid();
  const p = value.products, l = value.labels;
  if (!['MATCH', 'MISMATCH', 'UNKNOWN'].includes(p.status as string) || !['CLEAR', 'CONFLICT', 'UNKNOWN'].includes(l.status as string)) throw invalid();
  const sheets = rows(p.sheets,10).map(sheet), sheetsTotal = number(p.sheets_total), productsComplete = boolean(p.complete);
  const productsTruncated = truncation(p.truncated, sheetsTotal, sheets.length);
  if (p.status === 'MATCH' && sheets.some(row => row.status !== 'MATCH') || productsComplete && (
      p.status === 'UNKNOWN' || !sheetsTotal || !sheets.length || sheets.some(row => row.status === 'UNKNOWN' ||
        row.file_product_rows === 0 || row.file_unique_count === 0 ||
        [row.file_product_rows,row.file_unique_count,row.backend_record_count,row.backend_unique_count,row.matched_count,
          row.file_duplicate_count,row.backend_duplicate_count,row.missing_in_activity.total,row.extra_in_activity.total,
          row.file_duplicates.total,row.backend_duplicates.total].includes(null) || row.stage !== null &&
          [row.stage.baseline_product_rows,row.stage.baseline_unique_count,row.stage.added_count].includes(null)) ||
      !productsTruncated && (p.status === 'MISMATCH') !== sheets.some(row => row.status === 'MISMATCH'))) throw invalid();
  const conflicts = rows(l.conflicts,10).map(raw => {
    if (!record(raw) || !text(raw.label,256)) throw invalid();
    const ids = rows(raw.activity_ids,2), activities = rows(raw.activities,2).map(item => {
      if (!record(item) || typeof item.activity_id !== 'string' || !/^P[0-9]{1,79}$/.test(item.activity_id) || !text(item.name,256,true)) throw invalid();
      return {activity_id:item.activity_id,name:item.name,...timePair(item.start,item.end)};
    });
    if (ids.length !== 2 || activities.length !== 2 || ids[0] === ids[1] || ids.some((item,i) => item !== activities[i].activity_id)) throw invalid();
    const time = timePair(raw.overlap_start,raw.overlap_end);
    if (Date.parse(time.start) !== Math.max(...activities.map(item=>Date.parse(item.start))) ||
        Date.parse(time.end) !== Math.min(...activities.map(item=>Date.parse(item.end)))) throw invalid();
    return {activity_ids:ids as [string,string],label:raw.label,overlap_start:time.start,overlap_end:time.end,activities};
  });
  const labelsComplete = boolean(l.complete), conflictTotal = number(l.conflicts_total);
  if (!integer(l.observed_conflicts,0)) throw invalid();
  const labelsTruncated = truncation(l.truncated,l.observed_conflicts,conflicts.length);
  if (labelsComplete && (l.status === 'UNKNOWN' || conflictTotal !== l.observed_conflicts || (l.status === 'CLEAR') !== (conflictTotal === 0)) ||
      !labelsComplete && conflictTotal !== null) throw invalid();
  const expected = !value.complete ? 'UNKNOWN' : p.status === 'MISMATCH' || l.status === 'CONFLICT' ? 'FAIL' : 'PASS';
  if (value.complete && (!productsComplete || !labelsComplete) || value.outcome !== expected || outcome !== expected) throw invalid();
  return {source_state:'AVAILABLE',schema_version:1,review_id:value.review_id,complete:value.complete,outcome:expected,
    products:{status:p.status as ReviewResultFacts['products']['status'],complete:productsComplete,sheets_total:sheetsTotal,truncated:productsTruncated,sheets},
    labels:{status:l.status as ReviewResultFacts['labels']['status'],complete:labelsComplete,conflicts_total:conflictTotal,
      observed_conflicts:l.observed_conflicts,truncated:labelsTruncated,conflicts}};
}
function collection(value: unknown): CollectionStatus {
  if (!record(value)) throw invalid();
  if (value.source_state === 'NOT_CONNECTED' || value.source_state === 'UNAVAILABLE') {
    if (value.state !== 'UNKNOWN') throw invalid();
    return {source_state: value.source_state, state: 'UNKNOWN'};
  }
  if (value.source_state !== 'AVAILABLE' || value.schema_version !== 1 ||
      !['NOT_STARTED', 'RUNNING', 'WAITING_LOGIN', 'COMPLETED', 'INCOMPLETE', 'FAILED', 'UNKNOWN'].includes(value.state as string) ||
      !['WORKBOOK', 'PRODUCTS', 'ACTIVITIES', 'ARCHIVE'].includes(value.phase as string) ||
      !['DATA_QUERY', 'PAGE'].includes(value.source as string) || !timestamp(value.updated_at) ||
      !(value.started_at === null || timestamp(value.started_at)) || !(value.finished_at === null || timestamp(value.finished_at)) ||
      !(value.error_code === null || ['INVALID_INPUT', 'INCOMPLETE_SOURCE', 'WAITING_FOR_OPERATOR', 'BROWSER_READ_FAILED',
        'INTERNAL_ERROR', 'EVIDENCE_WRITE_FAILED', 'RECORD_WRITE_FAILED', 'LOG_WRITE_FAILED'].includes(value.error_code as string))) throw invalid();
  function counts(raw: unknown, keys: readonly string[]) {
    if (!record(raw) || !(raw.complete === null || typeof raw.complete === 'boolean')) throw invalid();
    const result: Record<string, number | boolean | null> = {complete: raw.complete};
    for (const key of keys) {
      if (!(raw[key] === null || integer(raw[key], 0))) throw invalid();
      result[key] = raw[key];
    }
    return result;
  }
  const activities=counts(value.activities,['records','total','details_read','details_total']) as CollectionFacts['activities'];
  if(record(value.activities)&&value.activities.details_failed!==undefined){
    const failed=value.activities.details_failed;
    if(failed!==null&&!integer(failed,0)||typeof failed==='number'&&activities.details_total!==null&&
      (failed>activities.details_total||activities.details_read!==null&&activities.details_read+failed>activities.details_total)||
      activities.complete===true&&failed!==null&&failed!==0)throw invalid();
    activities.details_failed=failed as number|null;
  }
  return {source_state: 'AVAILABLE', schema_version: 1, state: value.state as CollectionFacts['state'],
    phase: value.phase as CollectionFacts['phase'], source: value.source as CollectionFacts['source'],
    updated_at: value.updated_at, started_at: value.started_at as string | null, finished_at: value.finished_at as string | null,
    error_code: value.error_code as string | null,
    products: counts(value.products, ['records', 'total', 'pages']) as CollectionFacts['products'],
    activities};
}

function query(scope: ReviewCollectionScope) {
  if (!id(scope.actorId) || !brands.has(scope.brandId) || !['employee', 'admin'].includes(scope.view) ||
      scope.employeeId !== undefined && (!id(scope.employeeId) || scope.view === 'employee' && scope.employeeId !== scope.actorId)) {
    throw new ApiError(422, 'VALIDATION_ERROR');
  }
  const params = new URLSearchParams({brand_id: scope.brandId, application_id: reviewApplication});
  if (scope.employeeId) params.set('employee_id', scope.employeeId);
  return {path: (scope.view === 'admin' ? '/admin' : '/me') + '/review-collections', params};
}

function archive(value: unknown): Archive {
  if (!record(value)) throw invalid();
  const result: Archive = {};
  if (value.state !== undefined) {
    if (value.state !== 'PENDING' && value.state !== 'VERIFIED') throw invalid();
    result.state = value.state;
  }
  for (const key of ['inputs', 'output'] as const) {
    const phase = value[key];
    if (phase === undefined) continue;
    if (!record(phase) || !['NOT_STAGED', 'PENDING', 'VERIFIED'].includes(phase.state as string) || !Array.isArray(phase.files)) throw invalid();
    result[key] = {state: phase.state as ArchivePhase['state'], files: phase.files.map(file => {
      if (!record(file) || !id(file.file_id)) throw invalid();
      return {file_id: file.file_id};
    })};
  }
  return result;
}

function readItem(value: unknown, scope: ReviewCollectionScope): ReviewCollection {
  const owner = scope.view === 'employee' ? scope.actorId : scope.employeeId;
  if (!record(value) || !id(value.task_id) || !id(value.employee_id) || owner && value.employee_id !== owner ||
      value.brand_id !== scope.brandId || value.application_id !== reviewApplication || value.module_id !== 'P4' ||
      !integer(value.revision, 1) || typeof value.state !== 'string' || !/^[A-Z_]{1,64}$/.test(value.state) ||
      !['PASS', 'FAIL', 'UNKNOWN'].includes(value.review_outcome as string)) throw invalid();
  const checkedResult = reviewResult(value.review_result,value.review_outcome);
  const result: ReviewCollection = {
    task_id: value.task_id, employee_id: value.employee_id, brand_id: scope.brandId,
    application_id: reviewApplication, module_id: 'P4', revision: value.revision, state: value.state,
    review_outcome: checkedResult.outcome,
    collection: collection(value.collection),
    review_result: checkedResult,
  };
  if (value.execution_device!==undefined) {
    if(value.execution_device!=='browser'||!id(value.execution_id)||value.start_status!==undefined)throw invalid();
    result.execution_device='browser';
  }
  if (value.recovery!==undefined) {
    if (scope.view!=='admin'||!validRecovery(value.recovery)) throw invalid();
    result.recovery=value.recovery;
  }
  if (value.start_status!==undefined) {
    const status=value.start_status as typeof startStatuses[number];
    if (scope.view!=='employee' || !startStatuses.includes(status) || !['QUEUED','SCHEDULED'].includes(result.state)) throw invalid();
    result.start_status=status;
  }
  if (value.task_created_at!==undefined) {
    if (!timestamp(value.task_created_at)) throw invalid();
    result.task_created_at=value.task_created_at;
  }
  if (value.collection_source_mode === 'SIT_SYNTHETIC_ACCEPTANCE') {
    result.collection_source_mode = value.collection_source_mode;
  }
  for (const key of ['shop_id', 'execution_id'] as const) {
    if (value[key] !== undefined) {
      if (!id(value[key])) throw invalid();
      result[key] = value[key];
    }
  }
  if (value.progress_revision !== undefined) {
    if (!integer(value.progress_revision, 0)) throw invalid();
    result.progress_revision = value.progress_revision;
  }
  if (value.standard_sha256 !== undefined) {
    if (typeof value.standard_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.standard_sha256)) throw invalid();
    result.standard_sha256 = value.standard_sha256;
  }
  if (value.file_archive !== undefined) result.file_archive = archive(value.file_archive);
  if(value.scheduled_for!==undefined){if(!timestamp(value.scheduled_for))throw invalid();result.scheduled_for=value.scheduled_for;}
  if(value.schedule_id!==undefined){
    if(!id(value.schedule_id)||!result.execution_id||!result.scheduled_for||!['SCHEDULED','DISPATCHED','CANCELLED','BLOCKED'].includes(value.schedule_status as string))throw invalid();
    result.schedule_id=value.schedule_id;result.schedule_status=value.schedule_status as ReviewCollection['schedule_status'];
  }
  if(value.schedule_status!==undefined&&!result.schedule_id||value.state==='SCHEDULED'&&result.schedule_status!=='SCHEDULED'||value.state==='BLOCKED'&&result.schedule_status!=='BLOCKED')throw invalid();
  result.review_input=readReviewInput(value.review_input,result.standard_sha256);
  result.execution_source=readReviewExecutionSource(value.execution_source,timestamp);
  if(value.employee_name!==undefined){
    if(scope.view!=='admin'||typeof value.employee_name!=='string'||!value.employee_name.trim()||Array.from(value.employee_name).length>200||/\p{Cc}/u.test(value.employee_name))throw invalid();
    result.employee_name=value.employee_name;
  }
  if(value.trace!==undefined){if(scope.view!=='admin')throw invalid();result.trace=readReviewAuditTrace(value.trace,timestamp);}
  return result;
}

export type ReviewException='true'|'technical_failure'|'business_difference';
export type ReviewSource='AVAILABLE'|'PARTIAL'|'NO_DATA'|'NOT_CONNECTED'|'UNAVAILABLE';
export type ReviewCollectionFilter = {date_basis?:DateBasis;limit?: number; cursor?: string; from?: string; to?: string; state?: string;exception?:ReviewException};
export async function readReviewCollections(scope: ReviewCollectionScope, page: ReviewCollectionFilter = {}, signal?: AbortSignal): Promise<CorePage<ReviewCollection> & {source_state?:ReviewSource}> {
  const {path, params} = query(scope);
  const limit = page.limit ?? 50;
  if (!integer(limit, 1) || limit > 100 || page.cursor !== undefined && !page.cursor) throw new ApiError(422, 'VALIDATION_ERROR');
  params.set('limit', String(limit));
  if (page.cursor) params.set('cursor', page.cursor);
  if (page.from !== undefined || page.to !== undefined) {
    const validDay = (day?: string): day is string => Boolean(day && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
      Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day);
    if (!validDay(page.from) || !validDay(page.to) || page.from > page.to) throw new ApiError(422, 'VALIDATION_ERROR');
    params.set('from', page.from); params.set('to', page.to);
  }
  if (page.date_basis!==undefined) {
    if (!['task_created','business_completed'].includes(page.date_basis)||!page.from||!page.to) throw new ApiError(422,'VALIDATION_ERROR');
    params.set('date_basis',page.date_basis);
  }
  if (page.state !== undefined) {
    if (!['AWAITING_ORIGINAL', 'PREPARED', 'SCHEDULED', 'BLOCKED', 'QUEUED', 'CLAIMED', 'RUNNING', 'WAITING_FOR_USER', 'AUTH_EXPIRED', 'UPLOAD_PENDING',
      'VALIDATING', 'ARCHIVE_PENDING', 'COMPLETED', 'INCOMPLETE', 'FAILED', 'UNKNOWN', 'CANCELLED'].includes(page.state)) throw new ApiError(422, 'VALIDATION_ERROR');
    params.set('state', page.state);
  }
  if (page.exception!==undefined) {
    if (scope.view!=='admin' || !['true','technical_failure','business_difference'].includes(page.exception)) throw new ApiError(422,'VALIDATION_ERROR');
    params.set('exception',page.exception);
  }
  const value = await coreRequest<unknown>(path + '?' + params, {signal});
  if (!record(value) || (page.date_basis ? !validProjection(value,page.date_basis) : value.source !== 'core_service_task_workspaces') || !Array.isArray(value.items) ||
      !(value.next_cursor === null || typeof value.next_cursor === 'string' && value.next_cursor.length > 0) || value.items.length > limit) throw invalid();
  const items = value.items.map(item => readItem(item, scope));
  if (new Set(items.map(item => item.task_id)).size !== items.length) throw invalid();
  const shanghai = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
  if (items.some(item => {
    if (page.state && item.state !== page.state) return true;
    if (!page.from || !page.to) return false;
    const facts=item.collection.source_state==='AVAILABLE'?item.collection:undefined;
    const stamp=page.date_basis==='task_created' ? item.task_created_at :
      page.date_basis==='business_completed' ? facts?.finished_at : facts?.updated_at;
    if (!stamp) return true;
    const day = shanghai.format(new Date(stamp));
    return day < page.from || day > page.to;
  })) throw invalid();
  if (scope.view==='admin' && page.date_basis && value.source_state!==undefined) {
    const state=value.source_state as ReviewSource;
    if (!['AVAILABLE','NO_DATA','NOT_CONNECTED','UNAVAILABLE','PARTIAL'].includes(state) ||
        (!['AVAILABLE','PARTIAL'].includes(state) && (items.length || value.next_cursor!==null))) throw invalid();
    return {items,next_cursor:value.next_cursor,source_state:state};
  }
  return {items, next_cursor: value.next_cursor};
}

export async function readReviewCollection(scope: ReviewCollectionScope, taskId: string, signal?: AbortSignal, dateBasis?:DateBasis): Promise<ReviewCollection> {
  const {path, params} = query(scope);
  if (!id(taskId) || dateBasis!==undefined && !['task_created','business_completed'].includes(dateBasis)) throw new ApiError(422,'VALIDATION_ERROR');
  if (dateBasis) params.set('date_basis',dateBasis);
  const raw=await coreRequest<unknown>(path + '/' + encodeURIComponent(taskId) + '?' + params, {signal});
  if(scope.view==='admin' && dateBasis && record(raw) &&
      (raw.source!==undefined||raw.date_basis!==undefined||raw.source_state!==undefined) &&
      (raw.source_state!=='AVAILABLE'||!validProjection(raw,dateBasis))) throw invalid();
  const result = readItem(raw,scope);
  if (result.task_id !== taskId || dateBasis && !result.task_created_at) throw invalid();
  return result;
}

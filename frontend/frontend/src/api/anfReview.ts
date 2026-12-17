import {ApiError} from './core';
import {csrfValue} from './http.js';

export const anfApplication = 'p4-anf-hco-review' as const;
export const anfContract = 'af-hco-review-v1' as const;
export const anfMaxOriginalBytes = 20 * 1024 ** 2;
const brands: Record<string, 'ANF' | 'HCO'> = {
  e4df136a99874a164cf5910e8f8921c9: 'ANF', ac21743329a6a4f80f7be4438c19c5ef: 'HCO',
};
export type AnfScope = {employee_id: string; brand_id: string; application_id: typeof anfApplication; shop_id: string};
export type AnfColumnFilter = {column_index: number; values: string[]};
export type AnfSheetFilter = {sheet_name: string; price_flags: string[]; columns: AnfColumnFilter[]};
export type AnfSelection = {sheets: string[]; baseline_sheet?: string | null; filters: AnfSheetFilter[]; product_source: 'DATA_QUERY' | 'PAGE'};
export type AnfParameters = AnfSelection & {activity_id: string};
export type AnfFilterSelection = AnfSheetFilter & {column_index: number};
export type AnfFile = {name: string; size: number; sha256: string};
type ResponseScope = Omit<AnfScope, 'employee_id'> & {brand: 'ANF' | 'HCO'};
type Metadata = {scope: ResponseScope; standard_sha256: string; file_name: string; file_size: number};
export type AnfPreparation = {task_id: string; key: string; employee_id: string; original_state: 'VERIFIED' | 'PENDING'};
export type AnfPreparedPreview = AnfPreparation & {preview_sha256: string};
export type AnfInspection = Metadata & {preparation?: AnfPreparation} & {sheets: {name: string; valid: boolean; fields: Partial<Record<'brand' | 'flag' | 'code', number>>;
  headers: {index: number; label: string; letter: string}[]; estimated_rows: number | null; error: string | null; price_flag_options: {value: string; count: number}[]}[]};
export type AnfFilterValues = Metadata & {sheet_name: string; column_index: number; header: string; values: {key: string; label: string; count: number}[]};
export type AnfPreview = Metadata & {preparation?: AnfPreparation; preview_sha256?: string} & {sheets: {sheet_name: string; data_rows: number; matched_rows: number; unique_count: number;
  price_flags: string[]; applied_filters: {column_index: number; header: string; values: {key: string; label: string}[]}[]; is_baseline: boolean}[];
  additive_checked: boolean};
export type AnfArchiveFile = {object_id: string; role: string; name: string; mime: string; size: number; sha256: string; operation_id: string; file_id: string | null};
type ArchivePhase = {state: 'NOT_STAGED' | 'PENDING' | 'VERIFIED'; files: AnfArchiveFile[]};
export type AnfTask = {
  execution_device?: 'browser';
  task_id: string; employee_id: string; brand_id: string; application_id: typeof anfApplication; shop_id: string;
  brand: 'ANF' | 'HCO'; tool: 'anf'; operation: 'activity_review'; execution_contract: typeof anfContract; pilot: 1;
  standard_sha256: string; parameters: AnfParameters; state: string; revision: number;
  execution_id?: string; dispatch_issued_at?: string; review_outcome?: string | null;
  schedule_id?: string; scheduled_for?: string; schedule_status?: 'SCHEDULED' | 'DISPATCHED' | 'CANCELLED' | 'BLOCKED';
  schedule_rejection?:{outcome:'NOT_APPLIED';due_at:string;code:string};
  file_archive: {state: 'PENDING' | 'VERIFIED'; inputs: ArchivePhase; output: ArchivePhase};
};
export type AnfCreateBody = Omit<AnfScope, 'employee_id'> & {tool: 'anf'; operation: 'activity_review'; standard_sha256: string; parameters: AnfParameters};

const invalid = () => new ApiError(200, 'INVALID_RESPONSE');
const inputError = () => new ApiError(422, 'VALIDATION_ERROR');
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(v);
const text = (v: unknown, max = 2048): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);
const workbookHeader = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 2048 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v);
const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const sha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const only = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).every(k => keys.includes(k));
const strings = (v: unknown, max: number): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= max && v.every(x => text(x)) && new Set(v).size === v.length;
export function normalizeAnfSchedule(value:string):string {
  const match=typeof value==='string'&&value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/);
  if(!match)throw inputError();
  const fraction=value.match(/\.(\d+)/)?.[1];
  if(fraction&&/[1-9]/.test(fraction.slice(3)))throw inputError();
  const [,year,month,day,hour,minute,second,,offsetHour='0',offsetMinute='0']=match;
  const y=Number(year),m=Number(month),d=Number(day),days=new Date(Date.UTC(y,m,0)).getUTCDate();
  if(y<1000||m<1||m>12||d<1||d>days||Number(hour)>23||Number(minute)>59||Number(second)>59||Number(offsetHour)>23||Number(offsetMinute)>59||!Number.isFinite(Date.parse(value)))throw inputError();
  return new Date(value).toISOString();
}
export function assertAnfScope(scope: AnfScope) {
  if (!record(scope) || !only(scope, ['employee_id', 'brand_id', 'application_id', 'shop_id']) || !id(scope.employee_id) ||
    !Object.hasOwn(brands, scope.brand_id) || scope.application_id !== anfApplication || !text(scope.shop_id, 160)) throw inputError();
}
function columns(v: unknown): v is AnfColumnFilter[] {
  return Array.isArray(v) && v.length <= 30 && v.every(c => record(c) && only(c, ['column_index', 'values']) && count(c.column_index) && strings(c.values, 20000) && c.values.every(raw=>/^(s:|n:|d:|b:|null:)/.test(raw))) &&
    new Set(v.map(c => c.column_index)).size === v.length;
}
function sheetFilter(v: unknown): v is AnfSheetFilter {
  return record(v) && only(v, ['sheet_name', 'price_flags', 'columns']) && text(v.sheet_name, 31) && strings(v.price_flags, 100) && columns(v.columns);
}
export function normalizeAnfParameters(value: AnfParameters): AnfParameters {
  if (!record(value) || !only(value, ['activity_id', 'sheets', 'baseline_sheet', 'filters', 'product_source']) ||
      typeof value.activity_id !== 'string' || !/^P[0-9]{1,79}$/.test(value.activity_id) || !strings(value.sheets, 255) ||
      value.sheets.some(s => s.length > 31) || !(value.baseline_sheet == null || text(value.baseline_sheet, 31)) ||
      value.baseline_sheet != null && value.sheets.includes(value.baseline_sheet) ||
      !Array.isArray(value.filters) || !value.filters.every(sheetFilter) ||
      new Set(value.filters.map(f => f.sheet_name)).size !== value.filters.length ||
      value.filters.some(f => ![...value.sheets, value.baseline_sheet].includes(f.sheet_name)) ||
      !['DATA_QUERY', 'PAGE'].includes(value.product_source)) throw inputError();
  return {activity_id: value.activity_id, sheets: [...value.sheets], ...(value.baseline_sheet ? {baseline_sheet: value.baseline_sheet} : {}),
    filters: value.filters.map(f => ({sheet_name: f.sheet_name, price_flags: [...f.price_flags], columns: f.columns.map(c => ({column_index: c.column_index, values: [...c.values]}))})),
    product_source: value.product_source};
}
export function anfCanonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(anfCanonical).join(',') + ']';
  if (record(v)) return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + anfCanonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
export function assertAnfFile(file: File) {
  if (!(file instanceof File) || !file.size || file.size > anfMaxOriginalBytes || !text(file.name, 180) ||
    /[/\\]/.test(file.name) || !/\.xlsx$/i.test(file.name)) throw inputError();
}
const fileDescriptions = new WeakMap<File, Promise<AnfFile>>();
export async function describeAnfFile(file: File): Promise<AnfFile> {
  assertAnfFile(file);
  let description = fileDescriptions.get(file);
  if (!description) {description = computeFileDescription(file); fileDescriptions.set(file, description); description.catch(()=>fileDescriptions.delete(file));}
  return description;
}
async function computeFileDescription(file: File): Promise<AnfFile> {
  assertAnfFile(file);
  const bytes = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return {name: file.name, size: file.size, sha256: Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('')};
}
function query(scope: AnfScope) {
  assertAnfScope(scope);
  return new URLSearchParams({brand_id: scope.brand_id, application_id: scope.application_id, shop_id: scope.shop_id});
}
async function request(path: string, signal: AbortSignal, write?: {method: 'POST' | 'PUT'; body?: BodyInit; key?: string; headers?: Record<string, string>; readOnly?: true; timeoutMs?: 180000}) {
  signal.throwIfAborted();
  const uncertainOutcome = write && !write.readOnly ? 'UNKNOWN' : 'NOT_APPLIED';
  const headers = new Headers({Accept: 'application/json', ...write?.headers});
  if (write) {
    const csrf = csrfValue();
    if (!csrf) throw new ApiError(403, 'CSRF_FAILED');
    headers.set('X-CSRF-Token', csrf);
    if (write.key) headers.set('Idempotency-Key', write.key);
  }
  let response: Response;
  try { response = await fetch('/api/p4/v1/' + path, {method: write?.method ?? 'GET', body: write?.body, headers,
    signal: AbortSignal.any([signal, AbortSignal.timeout(write?.timeoutMs ?? 60000)]), credentials: 'same-origin', cache: 'no-store', redirect: 'error'}); }
  catch (error) {
    if ((!write || write.readOnly) && signal.aborted) throw error;
    throw new ApiError(0, 'NETWORK_UNAVAILABLE', '', uncertainOutcome);
  }
  if (response.status === 401 && !signal.aborted) window.dispatchEvent(new CustomEvent('portal-auth-expired'));
  const payload: unknown = await response.json().catch(() => {throw new ApiError(response.status, 'INVALID_RESPONSE', '', uncertainOutcome);});
  if (!response.ok || write && response.status === 202) {
    if (response.status === 422 && record(payload) && record(payload.detail) && payload.detail.code === 'INVALID_WORKBOOK' && text(payload.detail.message))
      throw new Error(payload.detail.message);
    const code = record(payload) && typeof payload.detail === 'string' && /^[A-Z0-9_]{1,100}$/.test(payload.detail) ? payload.detail : 'HTTP_' + response.status;
    throw new ApiError(response.status, response.status === 403 ? 'PERMISSION_DENIED' : response.status === 401 ? 'UNAUTHENTICATED' : code, '', uncertainOutcome);
  }
  return payload;
}
function responseScope(v: unknown, scope: AnfScope) {
  if (!record(v) || v.brand_id !== scope.brand_id || v.application_id !== scope.application_id || v.shop_id !== scope.shop_id || v.brand !== brands[scope.brand_id]) throw invalid();
}
function metadata(v: unknown, scope: AnfScope, file: AnfFile): asserts v is Metadata & Record<string, unknown> {
  if (!record(v)) throw invalid();
  responseScope(v.scope, scope);
  if (v.standard_sha256 !== file.sha256 || v.file_name !== file.name || v.file_size !== file.size) throw invalid();
}
async function prepare(path: string, scope: AnfScope, file: File, selection: unknown, signal: AbortSignal) {
  const params = query(scope), source = await describeAnfFile(file);
  const body = new FormData(); body.set('file', file); body.set('selection', JSON.stringify(selection));
  // Real SIT transfer plus parsing of the approved 15 MiB source took 67.9 s.
  // These three stateless inspections create no task or archived file.
  const data = await request('anf/' + path + '?' + params, signal, {method: 'POST', body, readOnly: true, timeoutMs: 180000});
  metadata(data, scope, source); return data;
}
export async function inspectAnfWorkbook(scope: AnfScope, file: File, signal: AbortSignal): Promise<AnfInspection> {
  return validateInspection(await prepare('workbook-inspections', scope, file, {}, signal));
}
function validateInspection(data: Metadata & Record<string, unknown>): AnfInspection {
  if (!Array.isArray(data.sheets) || !data.sheets.length || data.sheets.length > 255 || new Set(data.sheets.map(s => s?.name)).size !== data.sheets.length ||
      !data.sheets.every(s => record(s) && text(s.name, 31) && typeof s.valid === 'boolean' && record(s.fields) && Array.isArray(s.headers) &&
        (s.estimated_rows === null || count(s.estimated_rows)) && (s.error === null || text(s.error)) &&
        s.headers.every(h => record(h) && count(h.index) && workbookHeader(h.label) && typeof h.letter === 'string' && /^[A-Z]{1,3}$/.test(h.letter)) &&
        Array.isArray(s.price_flag_options) && s.price_flag_options.every(o => record(o) && text(o.value) && count(o.count) && o.count > 0) &&
        new Set(s.price_flag_options.map(o => o.value)).size === s.price_flag_options.length &&
        (s.valid ? ['brand', 'flag', 'code'].every(k => count((s.fields as Record<string, unknown>)[k])) && s.error === null : Object.keys(s.fields).length === 0))) throw invalid();
  return data as AnfInspection;
}
export async function filterAnfWorkbook(scope: AnfScope, file: File, selection: AnfFilterSelection, signal: AbortSignal, preparation?: AnfPreparation): Promise<AnfFilterValues> {
  if (!record(selection) || !only(selection, ['sheet_name', 'price_flags', 'columns', 'column_index']) || !count(selection.column_index) ||
    !sheetFilter({sheet_name: selection.sheet_name, price_flags: selection.price_flags, columns: selection.columns}) || selection.columns.some(c => c.column_index === selection.column_index)) throw inputError();
  const data = await prepareReference('workbook-filter-values', scope, file, selection, signal, preparation);
  if (data.sheet_name !== selection.sheet_name || data.column_index !== selection.column_index || !workbookHeader(data.header) || !Array.isArray(data.values) ||
    !data.values.every(v => record(v) && typeof v.key === 'string' && text(v.label) && count(v.count) && v.count > 0) ||
    new Set(data.values.map(v => v.key)).size !== data.values.length) throw invalid();
  return data as AnfFilterValues;
}
export async function previewAnfWorkbook(scope: AnfScope, file: File, selection: AnfSelection, signal: AbortSignal, preparation?: AnfPreparation): Promise<AnfPreview> {
  const normalized = normalizeAnfParameters({...selection, activity_id: 'P0'});
  const selected = [...normalized.sheets, ...(normalized.baseline_sheet ? [normalized.baseline_sheet] : [])];
  const data = await prepareReference('workbook-previews', scope, file, {sheets: normalized.sheets, baseline_sheet: normalized.baseline_sheet ?? null, filters: normalized.filters}, signal, preparation);
  if (typeof data.additive_checked !== 'boolean' || data.additive_checked !== Boolean(normalized.baseline_sheet) || !Array.isArray(data.sheets) || data.sheets.length !== selected.length ||
    !data.sheets.every((s, i) => record(s) && s.sheet_name === selected[i] && s.is_baseline === (s.sheet_name === normalized.baseline_sheet) &&
      count(s.data_rows) && count(s.matched_rows) && count(s.unique_count) && s.unique_count <= s.matched_rows && s.matched_rows <= s.data_rows &&
      strings(s.price_flags, 100) && Array.isArray(s.applied_filters) && s.applied_filters.every(f => record(f) && count(f.column_index) && workbookHeader(f.header) &&
        Array.isArray(f.values) && f.values.every(v => record(v) && typeof v.key === 'string' && text(v.label))) &&
      anfCanonical(s.price_flags) === anfCanonical(normalized.filters.find(f => f.sheet_name === s.sheet_name)?.price_flags ?? ['RL']) &&
      anfCanonical(s.applied_filters.map(f => ({column_index: f.column_index, values: f.values.map((v: {key: string}) => v.key)}))) ===
        anfCanonical(normalized.filters.find(f => f.sheet_name === s.sheet_name)?.columns ?? []))) throw invalid();
  return data as AnfPreview;
}

type PreparationRecord = {scope: AnfScope; file: AnfFile; key: string; attempted: boolean; preparation?: AnfPreparation};
const preparationStorageKey = (scope: AnfScope) => 'ops-anf-workbook:' + anfCanonical(scope);
function preparationIdentity(value: unknown, scope: AnfScope, key?: string): asserts value is AnfPreparation {
  if (!record(value) || !only(value, ['task_id','key','employee_id','original_state']) || !id(value.task_id) || value.task_id.length > 128 || !id(value.key) ||
      !['VERIFIED','PENDING'].includes(value.original_state as string) || value.employee_id !== scope.employee_id || key !== undefined && value.key !== key) throw invalid();
}
function readPreparationRecord(scope: AnfScope): PreparationRecord | null {
  const raw = localStorage.getItem(preparationStorageKey(scope));
  if (raw === null) return null;
  const row = JSON.parse(raw) as PreparationRecord;
  if (!row || anfCanonical(row.scope) !== anfCanonical(scope) || !id(row.key) || typeof row.attempted !== 'boolean' ||
      !row.file || !text(row.file.name,180) || !count(row.file.size) || !sha(row.file.sha256)) throw invalid();
  if (row.preparation) preparationIdentity(row.preparation, scope, row.key);
  return row;
}
function storePreparationRecord(row: PreparationRecord, previous: PreparationRecord | null) {
  if (anfCanonical(readPreparationRecord(row.scope)) !== anfCanonical(previous)) throw new Error('原表准备记录已在其他页面变化，请回原页面核对。');
  const key = preparationStorageKey(row.scope), encoded = JSON.stringify(row);
  localStorage.setItem(key, encoded);
  if (localStorage.getItem(key) !== encoded) throw new Error('无法保存原表准备记录，请保留当前页面。');
}
export function assertCurrentAnfPreparation(scope: AnfScope, file: AnfFile, preparation: AnfPreparedPreview) {
  const row = readPreparationRecord(scope);
  const identity = {task_id:preparation.task_id,key:preparation.key,employee_id:preparation.employee_id,original_state:preparation.original_state};
  preparationIdentity(identity,scope);
  if (!row || row.key !== preparation.key || anfCanonical(row.file) !== anfCanonical(file) ||
      anfCanonical(row.preparation) !== anfCanonical(identity) || preparation.original_state !== 'VERIFIED')
    throw new Error('原表准备记录已被使用或在其他页面变化，请重新读取原表。');
}
export function clearAnfWorkbookPreparation(scope: AnfScope, key: string) {
  const row = readPreparationRecord(scope);
  if (row?.key === key) localStorage.removeItem(preparationStorageKey(scope));
}
export type AnfWorkbookStage = 'checking' | 'lookup' | 'sending';
export async function prepareAnfWorkbook(scope: AnfScope, file: File, signal: AbortSignal, onDraft?: (sheets: AnfInspection['sheets'])=>void, onStage?: (stage:AnfWorkbookStage)=>void): Promise<AnfInspection> {
  assertAnfScope(scope);
  const source = await describeAnfFile(file), name = preparationStorageKey(scope);
  if (!navigator.locks) throw new Error('无法安全保存原表准备记录，请保留当前页面。');
  return navigator.locks.request(name, {mode:'exclusive', ifAvailable:true}, async lock => {
    if (!lock) throw new Error('原表正在另一个页面准备，请回原页面核对。');
    let row = readPreparationRecord(scope);
    if (!row || anfCanonical(row.file) !== anfCanonical(source)) {
      const next: PreparationRecord = {scope:{...scope},file:source,key:crypto.randomUUID(),attempted:false};
      storePreparationRecord(next,row); row = next;
    }
    let key = row.key;
    const sendOriginal = () => {
      onStage?.('sending');
      const body = new FormData(); body.set('file',file); body.set('selection','{}');
      return request('anf/workbook-preparations?' + query(scope),signal,{method:'POST',body,key,timeoutMs:180000});
    };
    let data: unknown;
    let resumedTask: string | undefined;
    let draftSheets: AnfInspection['sheets'] | undefined;
    if (row.attempted) {
      const params = query(scope); params.set('idempotency_key',key);
      onStage?.('lookup');
      const lookup = await request('anf/workbook-preparations?' + params,signal);
      if (!record(lookup) || lookup.status !== 'FOUND' || !record(lookup.inspection)) throw new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN');
      data = lookup.inspection;
      const draft = lookup.inspection.preparation;
      if (lookup.browser_job !== undefined || lookup.inspection.browser_job !== undefined) {
        responseScope(lookup.scope,scope);
        if (lookup.browser_job !== true || lookup.inspection.browser_job !== true || lookup.task !== null ||
            !record(draft) || draft.original_state !== 'VERIFIED' ||
            anfCanonical(lookup.preparation) !== anfCanonical(draft)) throw invalid();
      }
      // Only a matching, unfrozen draft with no reserved upload may receive the file again.
      if (record(draft) && draft.original_state === 'NOT_STAGED') {
        metadata(data,scope,source);
        responseScope(lookup.scope,scope);
        if (row.preparation || lookup.task !== null || !record(lookup.preparation) ||
            anfCanonical(lookup.preparation) !== anfCanonical(draft) || !id(draft.task_id) || draft.task_id.length > 128 ||
            draft.employee_id !== scope.employee_id || draft.key !== key ||
            anfCanonical(readPreparationRecord(scope)) !== anfCanonical(row)) throw invalid();
        signal.throwIfAborted();
        resumedTask = draft.task_id;
        draftSheets = validateInspection(data).sheets;
        onDraft?.(draftSheets);
        data = await sendOriginal();
      }
    } else {
      const next = {...row,attempted:true}; storePreparationRecord(next,row); row = next;
      data = await sendOriginal();
    }
    metadata(data,scope,source); preparationIdentity(data.preparation,scope,key);
    const expectedTask = resumedTask ?? row.preparation?.task_id;
    if (expectedTask && data.preparation.task_id !== expectedTask) throw invalid();
    if (data.preparation.original_state !== 'VERIFIED') throw new Error('正在核对原表归档，请稍后再次点击“读取原表”。');
    let result = validateInspection(data);
    if (draftSheets && anfCanonical(draftSheets) !== anfCanonical(result.sheets)) throw invalid();
    if (data.browser_job !== undefined) {
      // A lost create response can leave a consumed key behind. Only an explicit workbook read
      // starts a new draft. Never create or reconnect a browser job here.
      if (data.browser_job !== true) throw invalid();
      signal.throwIfAborted();
      const previousId = data.preparation.task_id;
      key = crypto.randomUUID();
      const next = {scope:{...scope},file:source,key,attempted:true};
      storePreparationRecord(next,row); row = next;
      data = await sendOriginal();
      metadata(data,scope,source); preparationIdentity(data.preparation,scope,key);
      if (data.browser_job !== undefined || data.preparation.task_id === previousId ||
          data.preparation.original_state !== 'VERIFIED') throw invalid();
      result = validateInspection(data);
    }
    storePreparationRecord({...row,preparation:data.preparation},row);
    return result;
  });
}
async function prepareReference(path: string, scope: AnfScope, file: File, selection: unknown, signal: AbortSignal, preparation?: AnfPreparation) {
  if (!preparation) return prepare(path,scope,file,selection,signal);
  preparationIdentity(preparation,scope);
  if (preparation.original_state !== 'VERIFIED') throw inputError();
  const source = await describeAnfFile(file), row = readPreparationRecord(scope);
  if (!row || row.key !== preparation.key || row.preparation?.task_id !== preparation.task_id || anfCanonical(row.file) !== anfCanonical(source)) throw inputError();
  const data = await request('anf/' + path + '?' + query(scope),signal,{method:'POST',readOnly:true,timeoutMs:180000,
    headers:{'Content-Type':'application/json'},body:JSON.stringify({preparation_id:preparation.task_id,selection})});
  metadata(data,scope,source);
  if (data.preparation !== undefined) {preparationIdentity(data.preparation,scope,preparation.key); if (data.preparation.task_id !== preparation.task_id) throw invalid();}
  if (path === 'workbook-previews' && !sha(data.preview_sha256)) throw invalid();
  return {...data,preparation};
}
export async function freezeAnfWorkbook(scope: AnfScope, parameters: AnfParameters, preparation: AnfPreparedPreview, signal: AbortSignal, device?: 'browser'): Promise<AnfTask> {
  preparationIdentity({task_id:preparation.task_id,key:preparation.key,employee_id:preparation.employee_id,original_state:preparation.original_state},scope);
  if (!sha(preparation.preview_sha256)) throw inputError();
  try {
    return writeTask(await request('anf/workbook-preparations/' + encodeURIComponent(preparation.task_id) + '/freeze?' + query(scope),signal,
    {method:'POST',key:preparation.key,headers:{'Content-Type':'application/json'},body:JSON.stringify({parameters:normalizeAnfParameters(parameters),preview_sha256:preparation.preview_sha256,execution_device:device})}),scope,preparation.task_id);
  } catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 409 && error.code === 'PREVIEW_BINDING_MISMATCH'))
      throw new ApiError(error.status,error.code,error.requestId,'NOT_APPLIED');
    throw error;
  }
}

function archivePhase(v: unknown): v is ArchivePhase {
  return record(v) && ['NOT_STAGED', 'PENDING', 'VERIFIED'].includes(v.state as string) && Array.isArray(v.files) &&
    v.files.every(f => record(f) && id(f.object_id) && text(f.role) && text(f.name, 180) && text(f.mime) && count(f.size) && f.size > 0 && sha(f.sha256) &&
      id(f.operation_id) && (f.file_id === null || id(f.file_id))) && (v.state !== 'VERIFIED' || v.files.length > 0 && v.files.every(f => f.file_id !== null));
}
export function validateAnfTask(value: unknown, scope: AnfScope, taskId?: string): AnfTask {
  assertAnfScope(scope);
  if (!record(value) || !id(value.task_id) || value.task_id.length > 128 || taskId !== undefined && value.task_id !== taskId ||
    value.employee_id !== scope.employee_id || value.brand_id !== scope.brand_id || value.application_id !== scope.application_id || value.shop_id !== scope.shop_id ||
    value.brand !== brands[scope.brand_id] || value.tool !== 'anf' || value.operation !== 'activity_review' || value.pilot !== 1 || value.execution_contract !== anfContract ||
    !sha(value.standard_sha256) || !count(value.revision) || value.revision < 1 ||
    !['AWAITING_ORIGINAL', 'PREPARED', 'SCHEDULED', 'BLOCKED', 'QUEUED', 'CLAIMED', 'RUNNING', 'WAITING_FOR_USER', 'AUTH_EXPIRED', 'UPLOAD_PENDING', 'VALIDATING', 'ARCHIVE_PENDING', 'UNKNOWN', 'COMPLETED', 'INCOMPLETE', 'SUCCEEDED', 'FAILED', 'CANCELLED'].includes(value.state as string) ||
    value.execution_device !== undefined && value.execution_device !== 'browser' ||
    value.execution_id !== undefined && !id(value.execution_id) || value.dispatch_issued_at !== undefined && (typeof value.dispatch_issued_at !== 'string' || !Number.isFinite(Date.parse(value.dispatch_issued_at))) ||
    !record(value.file_archive) || !['PENDING', 'VERIFIED'].includes(value.file_archive.state as string) || !archivePhase(value.file_archive.inputs) || !archivePhase(value.file_archive.output)) throw invalid();
  try {
    normalizeAnfParameters(value.parameters as AnfParameters);
    if(value.scheduled_for!==undefined)normalizeAnfSchedule(value.scheduled_for as string);
    if(value.schedule_id!==undefined&&(!id(value.schedule_id)||!id(value.execution_id)||value.scheduled_for===undefined||
      !['SCHEDULED','DISPATCHED','CANCELLED','BLOCKED'].includes(value.schedule_status as string)))throw invalid();
    if(value.schedule_status!==undefined&&value.schedule_id===undefined||value.state==='SCHEDULED'&&value.schedule_status!=='SCHEDULED'||
      value.state==='BLOCKED'&&value.schedule_status!=='BLOCKED')throw invalid();
    if(value.schedule_rejection!==undefined){
      const rejected=value.schedule_rejection;
      if(!record(rejected)||!only(rejected,['outcome','due_at','code'])||rejected.outcome!=='NOT_APPLIED'||
        value.state!=='PREPARED'||value.execution_id!==undefined||value.schedule_id!==undefined||value.scheduled_for===undefined||
        normalizeAnfSchedule(rejected.due_at as string)!==normalizeAnfSchedule(value.scheduled_for as string)||
        !['UNAUTHENTICATED','PERMISSION_DENIED','VALIDATION_ERROR','REVIEW_SCHEDULE_OUTSIDE_BINDING','REVIEW_SCHEDULE_OUTSIDE_ENVELOPE','SCHEMA_UNSUPPORTED'].includes(rejected.code as string))throw invalid();
    }
  } catch {throw invalid();}
  return value as AnfTask;
}
export async function readAnfTask(scope: AnfScope, taskId: string, signal: AbortSignal): Promise<AnfTask> {
  assertAnfScope(scope); if (!id(taskId) || taskId.length > 128) throw inputError();
  return validateAnfTask(await request('tasks/' + encodeURIComponent(taskId), signal), scope, taskId);
}
export async function lookupAnfPreparation(scope: AnfScope, key: string, signal: AbortSignal): Promise<AnfTask | null> {
  const params = query(scope); if (!id(key)) throw inputError(); params.set('idempotency_key', key);
  const data = await request('anf/task-preparations?' + params, signal);
  if (!record(data)) throw invalid(); responseScope(data.scope, scope);
  if (data.status === 'NOT_FOUND' && data.task === null) return null;
  if (data.status !== 'FOUND') throw invalid(); return validateAnfTask(data.task, scope);
}
export async function createAnfTask(scope: AnfScope, body: AnfCreateBody, key: string, signal: AbortSignal): Promise<AnfTask> {
  assertAnfScope(scope);
  if (!id(key) || !record(body) || !only(body, ['brand_id', 'application_id', 'shop_id', 'tool', 'operation', 'standard_sha256', 'parameters']) ||
    body.brand_id !== scope.brand_id || body.application_id !== scope.application_id || body.shop_id !== scope.shop_id || body.tool !== 'anf' || body.operation !== 'activity_review' || !sha(body.standard_sha256)) throw inputError();
  normalizeAnfParameters(body.parameters);
  const data = await request('tasks', signal, {method: 'POST', key, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  return writeTask(data, scope);
}
function writeTask(data: unknown, scope: AnfScope, taskId?: string) {
  try {return validateAnfTask(data, scope, taskId);} catch {throw new ApiError(200, 'INVALID_RESPONSE', '', 'UNKNOWN');}
}
export async function uploadAnfOriginal(scope: AnfScope, taskId: string, file: File, signal: AbortSignal): Promise<AnfTask> {
  assertAnfScope(scope); assertAnfFile(file); if (!id(taskId) || taskId.length > 128) throw inputError();
  return writeTask(await request('tasks/' + encodeURIComponent(taskId) + '/original', signal,
    {method: 'PUT', body: file, timeoutMs: 180000, headers: {'Content-Type': 'application/octet-stream', 'X-P4-Filename': encodeURIComponent(file.name)}}), scope, taskId);
}
export async function dispatchAnfTask(scope: AnfScope, taskId: string, signal: AbortSignal): Promise<AnfTask> {
  assertAnfScope(scope); if (!id(taskId) || taskId.length > 128) throw inputError();
  return writeTask(await request('tasks/' + encodeURIComponent(taskId) + '/dispatch', signal, {method: 'POST'}), scope, taskId);
}
export async function scheduleAnfTask(scope:AnfScope,taskId:string,dueAt:string,signal:AbortSignal):Promise<AnfTask> {
  assertAnfScope(scope);if(!id(taskId)||taskId.length>128)throw inputError();
  const due=normalizeAnfSchedule(dueAt);
  const task=writeTask(await request('tasks/'+encodeURIComponent(taskId)+'/schedule',signal,
    {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({due_at:due})}),scope,taskId);
  if(!task.schedule_id||!task.execution_id||!task.scheduled_for||normalizeAnfSchedule(task.scheduled_for)!==due)
    throw new ApiError(200,'INVALID_RESPONSE','','UNKNOWN');
  return task;
}

export async function readAnfWorkbookFreeze(scope: AnfScope, preparation: AnfPreparedPreview, signal: AbortSignal): Promise<AnfTask | null> {
  const params = query(scope); params.set('idempotency_key',preparation.key);
  const data = await request('anf/workbook-preparations?' + params,signal);
  if (!record(data) || data.status !== 'FOUND') throw new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN');
  preparationIdentity(data.preparation,scope,preparation.key);
  if (data.preparation.task_id !== preparation.task_id || data.preparation.original_state !== 'VERIFIED') throw invalid();
  if (data.task === null) return null;
  return validateAnfTask(data.task,scope,preparation.task_id);
}
export async function recoverFrozenAnfWorkbook(scope: AnfScope, preparation: AnfPreparedPreview, signal: AbortSignal): Promise<AnfTask> {
  const task = await readAnfWorkbookFreeze(scope,preparation,signal);
  if (!task) throw new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN');
  return task;
}
export {request as requestAnf, query as anfScopeQuery};

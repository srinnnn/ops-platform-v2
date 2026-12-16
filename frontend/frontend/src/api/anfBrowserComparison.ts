import {anfScopeQuery, assertCurrentAnfPreparation, requestAnf, type AnfPreview, type AnfScope} from './anfReview';
import {ApiError} from './core';

type Capture = {
  brand: 'ANF' | 'HCO'; activity_id: string; shop_id: string; total: number;
  pages: {number: number; codes: string[]}[]; first_codes: string[]; last_codes: string[];
};
type Sheet = {
  sheet_name: string; status: 'MATCH' | 'MISMATCH'; file_unique_count: number;
  backend_unique_count: number; matched_count: number; missing_in_activity: string[]; extra_in_activity: string[];
};
export type BrowserComparison = {total: number; sheets: Sheet[]};

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const codes = (v: unknown): v is string[] => Array.isArray(v) && v.every(code =>
  typeof code === 'string' && code.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(code));
const incomplete = () => new ApiError(409, 'BROWSER_CAPTURE_INCOMPLETE');
const invalid = () => new ApiError(200, 'INVALID_RESPONSE');

export function checkBrowserPreview(scope: AnfScope, preview: AnfPreview, activityId: string) {
  const {preparation, preview_sha256, scope: source} = preview;
  if (!preparation || !preview_sha256 || !/^[a-f0-9]{64}$/.test(preview_sha256) ||
    !/^P[0-9]{1,79}$/.test(activityId) || source.brand_id !== scope.brand_id ||
    source.application_id !== scope.application_id || source.shop_id !== scope.shop_id) {
    throw new ApiError(409, 'PREVIEW_BINDING_MISMATCH');
  }
  assertCurrentAnfPreparation(scope, {name: preview.file_name, size: preview.file_size, sha256: preview.standard_sha256},
    {...preparation, preview_sha256});
  return {preparation_id: preparation.task_id, preview_sha256};
}

// Only forward product fields from the extension. Never pass through a page message as the POST body.
function readCapture(value: unknown, preview: AnfPreview, activityId: string): Capture {
  if (!record(value) || value.brand !== preview.scope.brand || value.shop_id !== preview.scope.shop_id ||
      value.activity_id !== activityId) throw new ApiError(409, 'BROWSER_CAPTURE_MISMATCH');
  const {total, first_codes, last_codes} = value;
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 1 || total > 100000 ||
      !Array.isArray(value.pages) || !value.pages.length || value.pages.length > 10000 ||
      !codes(first_codes) || !codes(last_codes)) throw incomplete();
  let count = 0;
  const pages = value.pages.map((page: unknown, index) => {
    if (!record(page) || page.number !== index + 1 || !codes(page.codes) || !page.codes.length ||
        page.codes.length > 100) throw incomplete();
    count += page.codes.length;
    return {number: index + 1, codes: page.codes};
  });
  if (count !== total || JSON.stringify(first_codes) !== JSON.stringify(pages[0].codes) ||
    JSON.stringify(last_codes) !== JSON.stringify(pages[pages.length - 1].codes)) throw incomplete();
  return {brand: preview.scope.brand, shop_id: value.shop_id, activity_id: activityId, total, pages, first_codes, last_codes};
}

function verifyResult(data: unknown, preview: AnfPreview, capture: Capture): BrowserComparison {
  const selected = preview.sheets.filter(sheet => !sheet.is_baseline);
  if (!record(data) || data.activity_id !== capture.activity_id || data.preview_sha256 !== preview.preview_sha256 ||
    data.label_status !== 'NOT_CHECKED' || data.official !== false || data.total !== capture.total ||
    !Array.isArray(data.sheets) || !selected.length || data.sheets.length !== selected.length) throw invalid();
  const products = new Set(capture.pages.flatMap(page => page.codes));
  const sheets = data.sheets.map((sheet: unknown, index): Sheet => {
    const original = selected[index];
    if (!record(sheet) || sheet.sheet_name !== original.sheet_name || sheet.file_unique_count !== original.unique_count ||
        sheet.file_product_rows !== original.matched_rows || sheet.backend_record_count !== capture.total ||
        sheet.backend_unique_count !== products.size) throw invalid();
    const {matched_count, missing_in_activity: missing, extra_in_activity: extra} = sheet;
    if (typeof matched_count !== 'number' || !Number.isSafeInteger(matched_count) || matched_count < 0 ||
        !codes(missing) || !codes(extra) || matched_count + missing.length !== original.unique_count ||
        matched_count + extra.length !== products.size || new Set(missing).size !== missing.length ||
        new Set(extra).size !== extra.length || missing.some(code => products.has(code)) ||
        extra.some(code => !products.has(code))) throw invalid();
    const status = missing.length || extra.length ? 'MISMATCH' : 'MATCH';
    if (sheet.status !== status) throw invalid();
    return {sheet_name: original.sheet_name, status, file_unique_count: original.unique_count,
      backend_unique_count: products.size, matched_count, missing_in_activity: missing, extra_in_activity: extra};
  });
  return {total: capture.total, sheets};
}

export async function compareBrowserProducts(scope: AnfScope, preview: AnfPreview, activityId: string,
  payload: unknown, signal: AbortSignal) {
  const binding = checkBrowserPreview(scope, preview, activityId);
  const capture = readCapture(payload, preview, activityId);
  const body = JSON.stringify({...binding, activity_id: activityId, capture});
  if (new TextEncoder().encode(body).length > 4 * 1024 ** 2) throw new ApiError(413, 'BROWSER_CAPTURE_TOO_LARGE');
  const result = await requestAnf('anf/browser-comparisons?' + anfScopeQuery(scope), signal,
    {method: 'POST', readOnly: true, timeoutMs: 180000, headers: {'Content-Type': 'application/json'}, body});
  signal.throwIfAborted();
  checkBrowserPreview(scope, preview, activityId);
  return verifyResult(result, preview, capture);
}

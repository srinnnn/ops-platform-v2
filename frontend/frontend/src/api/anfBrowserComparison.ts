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
const productPromotions = ['ITEM_ACTIVITY', 'BINDING_ACTIVITY', 'FULL_FREE_ACTIVITY', 'OPTIONALLY_ACTIVITY',
  'EXCHANGE_ACTIVITY', 'SINGLE_PRODUCT_ACTIVITY', 'LINEATION_ACTIVITY'] as const;
type PromotionType = typeof productPromotions[number];
export type PeriodCheck = {value: string; status: 'NOT_PROVIDED' | 'MATCH' | 'MISMATCH' | 'UNCONFIRMED'; codes: string[]};
export type Promotion = {
  id: string; start: string; end: string; label: string; kind: number;
  sharable: boolean; shareType: string; all_products: boolean;
  sub_type?: PromotionType; offer?: string; phase?: '审核中' | '生效中' | '待生效';
};
type DuplicateCheck = {
  pending_ids: string[];
  matches: {id: string; start: string; end: string; codes: string[]}[];
};
export type BrowserReview = {
  activity: Promotion; list_total: number; elapsed_ms: number; label_validity: 'UNCONFIRMED';
  overlaps: (Promotion & {same_label: boolean; shared_count: number; rule_status: 'REVIEW_REQUIRED'})[];
  checked_at?: string; item_activity?: boolean; duplicate_check?: DuplicateCheck; period_check?: PeriodCheck[];
};
export type BrowserComparison = {total: number; sheets: Sheet[]; review?: BrowserReview};

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const promotionId = (id: unknown): id is string => typeof id === 'string' && /^P[0-9]{1,79}$/.test(id);
const codes = (v: unknown): v is string[] => Array.isArray(v) && v.every(code =>
  typeof code === 'string' && code.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(code));
const incomplete = () => new ApiError(409, 'BROWSER_CAPTURE_INCOMPLETE');
const invalid = () => new ApiError(200, 'INVALID_RESPONSE');

function timestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ||
      value.startsWith('0000')) return false;
  const iso = value.replace(' ', 'T') + '.000Z';
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString() === iso;
}

function readPromotion(raw: unknown, withDetails: boolean): Promotion {
  if (!record(raw)) throw invalid();
  const {id, start, end, label, kind, sharable, shareType, all_products} = raw;
  if (!promotionId(id) || !timestamp(start) || !timestamp(end) ||
      start > end || typeof label !== 'string' || typeof kind !== 'number' || !Number.isSafeInteger(kind) ||
      typeof sharable !== 'boolean' || typeof shareType !== 'string' || !shareType.trim() ||
      typeof all_products !== 'boolean') throw invalid();
  const promotion: Promotion = {id, start, end, label, kind, sharable, shareType, all_products};
  if (raw.sub_type !== undefined) {
    const subtype = productPromotions.find(value => value === raw.sub_type);
    if (!withDetails || !subtype || kind < 0 || (subtype === 'ITEM_ACTIVITY' && (kind === 6 || kind === 7))) throw invalid();
    promotion.sub_type = subtype;
  }
  if (withDetails) {
    const {offer, phase} = raw;
    if (offer !== undefined) {
      if (typeof offer !== 'string' || !offer.trim() || [...offer].length > 160 || /\p{Cc}/u.test(offer)) throw invalid();
      promotion.offer = offer;
    }
    if (phase !== undefined) {
      if (phase !== '审核中' && phase !== '生效中' && phase !== '待生效') throw invalid();
      promotion.phase = phase;
    }
  }
  return promotion;
}

function validProductCodes(value: unknown): value is string[] {
  return codes(value) && value.length > 0 && new Set(value).size === value.length &&
    value.every(code => /^[^#\s\p{Cc}][^\s\p{Cc}]{0,127}$/u.test(code));
}

function readPeriods(raw: unknown, total: number, sheets?: Sheet[]): PeriodCheck[] {
  if (!Array.isArray(raw)) throw invalid();
  const periods = new Set<string>();
  const participating = new Set<string>();
  const groups = raw.map((group: unknown): PeriodCheck => {
    if (!record(group)) throw invalid();
    const {value, status, codes: items} = group;
    if (typeof value !== 'string' || periods.has(value) ||
        (status !== 'NOT_PROVIDED' && status !== 'MATCH' && status !== 'MISMATCH' && status !== 'UNCONFIRMED') ||
        (status === 'NOT_PROVIDED') !== (value === '') || !validProductCodes(items)) throw invalid();
    periods.add(value);
    for (const code of items) participating.add(code);
    if (participating.size > total) throw invalid();
    return {value, status, codes: items};
  });
  if (sheets?.length) {
    // The union of matched products excludes only activity codes absent from every selected sheet.
    const unlisted = new Set(sheets[0].extra_in_activity);
    for (const sheet of sheets) {
      if (sheet.missing_in_activity.some(code => participating.has(code))) throw invalid();
      const extra = new Set(sheet.extra_in_activity);
      for (const code of unlisted) if (!extra.has(code)) unlisted.delete(code);
    }
    if (participating.size + unlisted.size !== total || [...unlisted].some(code => participating.has(code))) throw invalid();
  }
  return groups;
}

function readDuplicateCheck(raw: unknown, review: BrowserReview, total: number): DuplicateCheck {
  const {activity, overlaps, list_total} = review;
  const crossKind = review.item_activity && (activity.kind === 0 || activity.kind === 2);
  if (!record(raw) || !Array.isArray(raw.pending_ids) || !Array.isArray(raw.matches) ||
      (!activity.sub_type && overlaps.some(peer => peer.kind !== activity.kind && !(crossKind && (peer.kind === 0 || peer.kind === 2)))) ||
      overlaps.length + raw.pending_ids.length + 1 > list_total) throw invalid();
  const seen = new Set([activity.id, ...overlaps.map(peer => peer.id)]);
  const pending_ids = raw.pending_ids.map((id: unknown) => {
    if (!promotionId(id) || seen.has(id)) throw invalid();
    seen.add(id);
    return id;
  });
  const expected = new Map(overlaps.filter(peer => peer.shared_count > 0).map(peer => [peer.id, peer]));
  if (raw.matches.length !== expected.size) throw invalid();
  const products = new Set<string>();
  const matches = raw.matches.map((row: unknown) => {
    if (!record(row) || !promotionId(row.id)) throw invalid();
    const peer = expected.get(row.id);
    if (!peer) throw invalid();
    expected.delete(row.id);
    const start = activity.start > peer.start ? activity.start : peer.start;
    const end = activity.end < peer.end ? activity.end : peer.end;
    if (row.start !== start || row.end !== end || !validProductCodes(row.codes) ||
        row.codes.length !== peer.shared_count) throw invalid();
    for (const code of row.codes) products.add(code);
    if (products.size > total) throw invalid();
    return {id: peer.id, start, end, codes: row.codes};
  });
  return {pending_ids, matches};
}

export function readBrowserReview(raw: unknown, activityId: string, total: number, sheets?: Sheet[]): BrowserReview {
  if (!record(raw)) throw invalid();
  const {list_total, elapsed_ms, label_validity, overlaps, checked_at, item_activity} = raw;
  if (checked_at !== undefined && (!timestamp(checked_at) || typeof item_activity !== 'boolean' ||
      raw.duplicate_check === undefined)) throw invalid();
  const activity = readPromotion(raw.activity, checked_at !== undefined);
  if (activity.sub_type && item_activity !== (activity.sub_type === 'ITEM_ACTIVITY')) throw invalid();
  if (activity.id !== activityId || !Array.isArray(overlaps) || label_validity !== 'UNCONFIRMED' ||
      typeof list_total !== 'number' || !Number.isSafeInteger(list_total) || list_total < overlaps.length + 1 ||
      typeof elapsed_ms !== 'number' || !Number.isSafeInteger(elapsed_ms) || elapsed_ms < 0) throw invalid();
  const seen = new Set([activity.id]);
  const targetLabel = activity.label.trim();
  const checked = overlaps.map((row: unknown): BrowserReview['overlaps'][number] => {
    if (!record(row)) throw invalid();
    const peer = readPromotion(row, checked_at !== undefined);
    const {shared_count, same_label, rule_status} = row;
    if (!!peer.sub_type !== !!activity.sub_type || seen.has(peer.id) || peer.end < activity.start || peer.start > activity.end ||
        typeof shared_count !== 'number' || !Number.isSafeInteger(shared_count) ||
        shared_count < 0 || shared_count > total || (peer.all_products && shared_count !== total) ||
        same_label !== (!!targetLabel && targetLabel === peer.label.trim()) ||
        rule_status !== 'REVIEW_REQUIRED') throw invalid();
    seen.add(peer.id);
    return {...peer, shared_count, same_label, rule_status};
  });
  const review: BrowserReview = {activity, list_total, elapsed_ms, label_validity, overlaps: checked};
  if (checked_at !== undefined && typeof item_activity === 'boolean') {
    review.checked_at = checked_at;
    review.item_activity = item_activity;
  }
  if (raw.period_check !== undefined) review.period_check = readPeriods(raw.period_check, total, sheets);
  if (raw.duplicate_check !== undefined) review.duplicate_check = readDuplicateCheck(raw.duplicate_check, review, total);
  return review;
}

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
  const result: BrowserComparison = {total: capture.total, sheets};
  if (data.review !== undefined) result.review = readBrowserReview(data.review, capture.activity_id, products.size, sheets);
  return result;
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

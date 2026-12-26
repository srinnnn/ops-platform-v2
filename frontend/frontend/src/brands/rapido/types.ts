import type {operationNames} from './constants';

export type Operation = keyof typeof operationNames;
export type ExcelOperation = 'listing_before' | 'listing_after' | 'price';
export type Creation = 'coupon' | 'promotion_review' | 'promotion_standard';
export type SizeMode = 'new' | 'old';
export type FileRole = 'processed' | 'original' | 'rules' | 'backend' | 'listing' | 'price' | 'commission' | 'follow' | 'time';
export interface ArchivedFile {
  file_id?: string;
  role?: string;
  name?: string;
  filename?: string;
  size: number;
  sha256: string;
}

export interface Difference {
  field: string;
  expected?: unknown;
  actual?: unknown;
}
export interface ReviewRow extends Difference {
  id?: number;
  kind?: string;
  item_key?: string;
  key?: string;
  sku?: string;
  status: string;
  reason?: string;
  source?: unknown;
  target?: unknown;
}
export interface Handling {handled: boolean; note: string}
export interface GeneratedProducts {
  count: number;
  size_mode: SizeMode;
  content_base64: string;
  sha256: string;
  issues: {sheet: string; row: number; sku: string; field: string; reason: string}[];
}

export interface CouponRecord {
  coupon_id?: string;
  number?: string;
  url?: string;
  publicationStatus?: string;
  fields: Record<string, unknown>;
  warnings?: string[];
}
export interface CouponItem {
  key: string;
  record: CouponRecord;
  status?: string;
  note?: string;
  checks?: (Difference & {status: string})[];
}
export interface CouponPacket {
  task_id: string;
  standard_sha256: string;
  operation: 'coupon';
  collection_complete: boolean;
  records: CouponRecord[];
  platform_identity: {subject: string; coupon_ids: string[]};
}
export interface CouponReview {
  coupon_id: string;
  status: 'passed' | 'problem';
  note: string;
}
export interface TimeReview {
  fixedCount: number;
  relativeCount: number;
  overlapCount: number;
  boundaryCount: number;
  unpublishedCount: number;
  pendingCount: number;
  windows?: {stage: string; reason?: string}[];
}

export interface Activity {
  rule_id: string;
  name: string;
  kind: 'AMOUNT_OFF' | 'QUANTITY_DISCOUNT';
  starts_at: string;
  ends_at: string;
}
export interface PromotionCapture {
  scope: Activity;
  listing: {total: number; pages: number};
  packet: {before: object; after: object; selection: object | null};
  evidence: object | null;
}
export type Coverage = 'RAPIDO' | 'RAPIDO_BEANPOLE';
export interface Tier {threshold: string; value: string}
export interface Products {
  starts_at: string;
  ends_at: string;
  codes: string[];
  tiers: Tier[];
}
export interface Exclusions {
  exclusion: 'NONE' | 'LIST' | 'UNKNOWN';
  excluded_codes: string[];
}
export interface ManualStandard extends Products, Exclusions {
  scope: Activity;
  coverage: Coverage;
  product_scope: 'ALL' | 'SELECTED';
}
export interface StandardContent extends Exclusions {
  standard: Products & {scope: 'ALL' | 'SELECTED'; name: string; kind: Activity['kind']};
}
export interface Preview {
  content: StandardContent;
  standard_sha256: string;
  next_version: number;
}
export interface Confirmation {
  scope: Activity;
  coverage: Coverage;
  content: StandardContent;
  expected_version: number;
  standard_sha256: string;
}
export interface StandardVersion extends Task {
  version: number;
  coverage: Coverage;
  scope: Activity;
  standard_sha256: string;
}
export interface Inspection {
  actual: StandardContent['standard'];
  checks: {label: string; actual: string; matched: boolean}[];
}
export interface Comparison {
  outcome: string;
  differences: Difference[];
  missing_codes: string[];
  extra_codes: string[];
  excluded_selected: string[];
  issues: string[];
  brand_check?: string;
  exclusion_check?: string;
}

export interface ReviewResult {
  counts?: Record<string, number>;
  outcome?: string;
  results?: ReviewRow[];
  sourceOnly?: string[];
  timeReview?: TimeReview;
  records?: CouponItem[];
  comparison?: Comparison;
  inspection?: Inspection;
  brand_counts?: {rapido: number; beanpole: number; sport: number; unknown: number; verified: boolean};
  issues?: string[];
  summary?: Record<string, unknown>;
}

export interface Task {
  task_id: string;
  employee_id: string;
  brand_id: string;
  application_id: string;
  shop_id?: string;
  operation?: Operation;
  execution_contract?: string;
  state: string;
  revision: number;
  created_at?: string;
  retention_state?: string;
  summary?: ReviewResult & Record<string, unknown>;
  result?: ReviewResult;
  review_result?: ReviewResult;
  files?: ArchivedFile[] | Record<string, ArchivedFile>;
  file_archive?: {inputs?: {files?: ArchivedFile[]}};
  original_file?: ArchivedFile;
  issue_handling?: Record<string, Handling>;
  coupon_ids?: string[];
  reviews?: Record<string, Omit<CouponReview, 'coupon_id'>>;
  standard_sha256?: string;
  expected_standard_version?: number | null;
  expected_standard_sha256?: string | null;
  scope?: Activity;
  rule_id?: string;
  version?: number;
  content?: StandardContent;
  coverage?: Coverage;
}

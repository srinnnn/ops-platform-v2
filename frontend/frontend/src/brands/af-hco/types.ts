import type {Scope} from './constants';

export interface Sheet {
  name: string;
  valid: boolean;
  error?: string;
  fields: {flag?: number; brand?: number};
  header_row: number;
  headers: {index: number; label: string; letter: string}[];
  price_flag_options: {value: string; count: number}[];
}
export interface Inspection {
  scope: Scope;
  standard_sha256: string;
  file_name: string;
  sheets: Sheet[];
  preparation?: Preparation;
}
export interface Preparation {
  task_id: string;
  key: string;
  employee_id: string;
  original_state: string;
  file_id?: string;
}
export interface Column {
  column_index: number;
  values: string[];
}
export interface Filter {
  sheet_name: string;
  price_flags: string[];
  columns: Column[];
}
export interface Selection {
  sheets: string[];
  baseline_sheet: string | null;
  filters: Filter[];
}
export interface Preview {
  scope: Scope;
  standard_sha256: string;
  preview_sha256: string;
  sheets: {
    sheet_name: string; is_baseline: boolean; data_rows: number; brand_rows: number;
    matched_rows: number; unique_count: number; periods: {value: string; count: number}[];
  }[];
}
export interface Freeze {
  parameters: Selection & {activity_id: string; product_source: 'DATA_QUERY'};
  preview_sha256: string;
  execution_device: 'browser';
  header_row: number | null;
  dispatch_issued_at: string;
  scheduled_for?: string;
}

export interface Activity {
  id?: string;
  start?: string;
  end?: string;
  original_end?: string;
  timing_end?: string;
  deadline_status?: string;
  label?: string;
  sharable?: boolean;
  shareType?: string;
  shared_count?: number;
}
type Codes = string[] | {items: string[]; total: number; truncated: boolean};
export interface ResultSheet {
  sheet_name: string;
  status: string;
  matched_count?: number;
  missing_in_activity?: Codes;
  extra_in_activity?: Codes;
  missing_count?: number;
  extra_count?: number;
  file_duplicate_count?: number;
  file_unique_count?: number;
  complete?: boolean;
  truncated?: boolean;
  stage?: {
    baseline_sheet: string; baseline_unique_count: number; new_unique_count?: number; added_count?: number;
    cumulative_unique_count?: number; missing_new?: string[]; missing_baseline?: string[];
  };
}
export interface Review {
  activity?: Activity;
  checked_at?: string;
  target_expired?: boolean;
  deadline_review_status?: string;
  unconfirmed_deadline_ids?: string[];
  duplicate_check?: {
    pending_ids?: string[]; unconfirmed_deadline_ids?: string[];
    matches?: {id: string; start: string; end: string; codes: string[]}[];
  };
  period_check?: {value: string; status: string; codes?: string[]}[];
  overlaps?: Activity[];
  period_status_counts?: Record<string, number>;
  overlap_count?: number;
  match_count?: number;
  pending_count?: number;
  unconfirmed_deadline_count?: number;
}
export interface Result extends Review {
  review_available?: boolean;
  products?: {complete: boolean; truncated: boolean; sheets_total: number; sheets: ResultSheet[]};
  labels?: {status: string; conflicts_total: number; complete: boolean; truncated: boolean};
  status?: string;
  outcome?: string;
  review?: Review;
  activity_id?: string;
  total?: number;
  sheets?: ResultSheet[];
  complete?: boolean;
  truncated?: boolean;
}
export interface Binding {
  preparation_id: string;
  preview_sha256: string;
  activity_id: string;
}
export interface Job extends Binding {
  brand: string;
  task_name: string;
  execution_id?: string;
  status: string;
  stage: string;
  read: number;
  total: number;
  result?: Result;
  claim_id?: string;
}
interface OriginalFile {
  file_id?: string;
  name?: string;
  mime?: string;
  size?: number;
  sha256?: string;
}
export interface Task {
  task_id: string;
  employee_id: string;
  application_id: string;
  brand_id: string;
  shop_id: string;
  brand?: string;
  state: string;
  execution_contract?: string;
  execution_id?: string;
  execution_device?: string;
  scheduled_for?: string;
  parameters?: Freeze['parameters'];
  dispatch_issued_at?: string;
  preview_sha256?: string;
  standard_sha256?: string;
  preparation_state?: string;
  retention_state?: string;
  original_file?: OriginalFile & {name: string};
  file_archive?: {inputs?: {files?: OriginalFile[]}};
  browser_job?: Job;
  review_outcome?: string;
  review_result?: Result;
  result?: Result;
  summary?: Result;
}

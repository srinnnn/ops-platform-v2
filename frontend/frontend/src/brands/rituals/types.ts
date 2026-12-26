import type {channels} from './constants';

export type Channel = typeof channels[number];
export type Scope = {employee: string; brandId: string};
export type ChannelShops = Record<Channel, string>;
export interface ReviewConfig {
  brand_id: string;
  application_id: string;
  shop_id: string;
  execution_contract: string;
  channel_shops: ChannelShops;
}

export interface Region {
  document_sha256: string;
  page: number;
  bbox: [number, number, number, number];
  text: string;
  method: string;
}
export interface Candidate {
  code: string;
  suggested_name?: string;
  suggested_specification?: string;
  suggested_price_minor: number | null;
  regions: Region[];
}
export interface PageReview {
  page: number;
  text_chars: number;
  image_count: number;
  candidate_count: number;
  reasons: string[];
}
export interface ReviewDocument {
  sha256: string;
  name: string;
  page_count: number;
  selected_pages: number[];
  page_reviews: PageReview[];
  candidates?: Candidate[];
}
export interface StandardRow {
  code: string;
  name: string;
  specification: string;
  price_minor: number;
  currency: 'CNY';
  price_field: 'base_sale_price';
  channels: Channel[];
  source_regions: Region[];
  confirmation_note: string;
}
export type Decision = {kind: 'include'; row: StandardRow} | {kind: 'exclude'; reason: string};
export type Pages = Record<string, number[]>;
export type PageNotes = Record<string, Record<string, string>>;
export interface ConfirmationReview {
  batch_id: string;
  documents: string[];
  selected_pages: Pages;
  scope_attested: Record<string, boolean>;
  page_reviews: Pages;
  page_notes: PageNotes;
  rows: StandardRow[];
  excluded_codes: Record<string, string>;
}

export interface Pause {
  channel?: Channel;
  reason: string;
  stage?: string;
  issue?: string;
  retryAt?: number | null;
  retry_at?: number | null;
}
export interface ArchivedFile {
  file_id: string;
  name: string;
  size: number;
  sha256: string;
  role?: string;
}
export interface Match {
  product_id: string | number;
  product_title?: string;
  sku_id: string | number;
  status: string;
  price_minor?: number | null;
  actual_minor?: number | null;
  difference_minor: number | null;
}
export interface ChannelResult {
  status: string;
  reasons?: string[];
  matches: Match[];
}
export interface ResultRow {
  code: string;
  name: string;
  specification?: string;
  status: string;
  price_minor?: number;
  standard_minor?: number;
  channels: Partial<Record<Channel, ChannelResult>>;
}
export interface ReviewResult {
  status: string;
  total?: number;
  counts?: Partial<Record<'PASS' | 'FAIL' | 'INCOMPLETE', number>>;
  rows?: ResultRow[];
}
export interface RitualsTask {
  task_id: string;
  revision?: number;
  state: string;
  batch_id?: string;
  created_at?: string;
  employee_id?: string;
  brand_id?: string;
  application_id?: string;
  shop_id?: string;
  execution_contract?: string;
  channel_shops?: ChannelShops;
  standard_sha256?: string;
  rows?: StandardRow[];
  collection_state?: Pause;
  capture_sha256?: string | null;
  retention_state?: string;
  review_outcome?: string;
  review_result?: {outcome?: string} | null;
  result?: ReviewResult | null;
  file_archive?: {inputs?: {state?: string; files?: ArchivedFile[]}; output?: {state?: string; files?: ArchivedFile[]}};
}

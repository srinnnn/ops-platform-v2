export interface ReviewConfig {
  brand_id: string;
  application_id: string;
  shop_id: string;
  store_name: string;
  execution_contract: string;
  read_only: true;
}

export interface Inspection {
  sha256: string;
  mapping_confirmation_required: boolean;
  sheets: {name: string; rows: {number: number; values: unknown[]}[]}[];
}

export interface Mapping {
  sheet: string;
  header_row: number;
  grain: 'PLU' | 'SKU';
  code_column: number;
  price_column: number;
  product_column?: number;
}

export interface Inventory {
  operator_id: string;
  submitted_after: string;
  expected_products: number;
  expected_skus: number;
  expected_parts: number;
  baseline_ids: string[];
  inventory_sha256: string;
  selling_count: number;
  warehouse_count: number;
  selling_ids_sha256: string;
}

export interface CaptureMetadata {
  shop_id: string;
  export_task_id: string;
  file_name: string;
  sha256: string;
  size: number;
  created_at: string;
  downloaded_at: string;
  workbook_count: number;
  operator_id: string;
}

export interface FileMeta {
  file_id?: string;
  name: string;
  size: number;
  sha256: string;
  mime?: string;
}

export type PreviewRow = Record<string, string | number | null | boolean>;
export interface Result {
  verification_result?: string;
  outcome?: string;
  input_rows?: number;
  catalog_products?: number;
  catalog_skus?: number;
  compared_skus?: number;
  matched_skus?: number;
  different_skus?: number;
  issues?: number;
  differences_preview?: PreviewRow[];
  exceptions_preview?: PreviewRow[];
}

export interface Task extends Result {
  task_id: string;
  employee_id: string;
  brand_id: string;
  application_id: string;
  shop_id: string;
  store_name?: string;
  state: string;
  execution_contract?: string;
  standard_sha256?: string;
  parameters?: {mapping?: Mapping};
  created_at?: string;
  retention_state?: string;
  inventory?: Inventory;
  export_task_id?: string;
  result?: Result;
  review_result?: Result;
  summary?: Result;
  original_file?: FileMeta;
  result_file?: FileMeta;
  file_archive?: {inputs?: {files: FileMeta[]}; outputs?: {files: FileMeta[]}};
}

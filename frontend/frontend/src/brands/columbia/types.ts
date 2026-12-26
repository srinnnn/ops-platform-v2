import type {operations, roleNames} from './constants';

export type Mode = keyof typeof operations;
export type Operation = Mode | 'fixed-price-custom';
export type Role = keyof typeof roleNames;
export type Parameters = Record<string, unknown>;
export interface Submission {
  operation: Operation;
  files: Partial<Record<Role, File>>;
  parameters: Parameters;
}
export interface Preview {
  workbooks: Partial<Record<Role, string[]>>;
  columns?: {column: string; samples: string[]}[];
  selection?: Parameters;
  source_rows?: {sheet: string; row: number; day: string; speech: string; errors: string[]}[];
}

export interface ArchiveFile {
  name: string;
  size: number;
  sha256: string;
  file_id?: string;
}
export interface Task {
  task_id: string;
  employee_id: string;
  brand_id: string;
  application_id: string;
  execution_contract?: string;
  shop_id?: string;
  idempotency_key?: string;
  operation: Operation;
  state: string;
  retention_state?: string;
  summary?: Record<string, unknown>;
  result?: {
    issues?: {message: string}[];
    records?: {
      status: string; task_name?: string; coupon?: string; style?: string; sku_id?: string; product_id?: string;
      reason?: string; reasons?: string[];
    }[];
  };
  originals?: Partial<Record<Role, ArchiveFile>>;
  report?: ArchiveFile;
}

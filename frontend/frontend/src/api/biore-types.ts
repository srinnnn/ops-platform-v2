import type { Standard } from './p4';

export interface Mapping {
  sheet: string;
  start_row: number;
  end_row: number;
  columns: Record<string, string>;
  block_id?: string;
  row_numbers?: number[];
}
export interface Option extends Mapping {
  id: string;
  item_rows?: number;
  period?: { start: string; end: string } | null;
}
export interface SourceFile {
  sha256: string;
  name: string;
  size: number;
}
export interface Upload extends SourceFile {
  file_id: string;
  sheets: string[];
  options: Option[];
  recommended_id?: string | null;
}
export interface Preview {
  input_manifest_ref: string;
  standard: Standard;
  entries: Record<string, unknown>[];
  gift_rules: Record<string, unknown>[];
  warnings: string[];
}
export interface Device {
  state: 'READY' | 'OFFLINE' | 'UNAVAILABLE';
  message: string;
}

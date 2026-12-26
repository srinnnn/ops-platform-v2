export interface Mapping {
  sheet: string;
  header_row: number;
  start_row: number;
  end_row: number;
  item_id_column: number;
  price_column?: number;
  final_price_column?: number;
  official_discount_column?: number;
  item_discount_column?: number;
  coupon_column?: number;
  fixed_gift_column?: number;
  sku_column?: number;
  no_coupon: boolean;
  no_fixed_gift: boolean;
  no_sku: boolean;
  no_order_gift: boolean;
  order_gift_sheet?: string;
}

export interface Sheet {
  name: string;
  suggested_mapping: Partial<Mapping>;
  sample_rows: string[][];
  missing: string[];
}

export interface Inspection {
  sheets: Sheet[];
}

export interface ArchiveFile {
  file_id?: string;
  size: number;
  sha256: string;
  name: string;
  mime: string;
}

export interface Product {
  item_id: string;
  sku_id: string | null;
}

export const categories = {
  calculation: '优惠独立验算', coupon: '优惠券配置', stock: '券量预警',
  fixed_gift: '商品固定赠品', order_gift: 'OMS 订单条件加赠', price: '当前普惠券后价',
};
export type Category = keyof typeof categories;
export interface Result extends Partial<Product> {
  result_id: string;
  category: Category;
  status: string;
  reason: string;
  expected?: string | number;
  actual?: string | number | string[] | {threshold?: string | number; gifts?: {name: string}[]};
  color?: string;
  standard?: {cell: string; raw: string};
  activity_code?: string;
}

export interface Task {
  task_id: string;
  employee_id: string;
  brand_id: string;
  application_id: string;
  execution_contract: string;
  state: string;
  created_at?: string;
  received_at?: string;
  capture_sha256?: string;
  retention_state?: string;
  original_file?: ArchiveFile;
  audit_file?: ArchiveFile;
  original_ready?: boolean;
  failure_reason?: string;
  acknowledged_count?: number;
  plan?: {mapping: Mapping; entries: Product[]};
  summary?: Partial<Record<Category, Record<string, number>>>;
  results?: Result[];
  acknowledgements?: {result_ids: string[]; employee_id: string; acknowledged_at: string}[];
}

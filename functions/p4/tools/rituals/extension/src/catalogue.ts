import type {Snapshot} from './protocol';
export type CatalogueItem={product_id:string;product_title:string;sku_id:string;sku_code:string;specification:string;
  price_minor:number|null;live:boolean;verified:boolean;revision:string|null};
export type Catalogue={channel:Snapshot['channel'];shop_id:string;shop_name:string;page_url:string;adapter_version:string;
  requested_codes:string[];complete:boolean;items:CatalogueItem[];errors:string[];captured_at:number;product_count:number};

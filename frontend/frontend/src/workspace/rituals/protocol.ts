export type Region = {document_sha256: string; page: number; bbox: [number, number, number, number]; text: string; method: 'text'|'manual'};
export type Candidate = {candidate_id: string; code: string; name_hint: string; suggested_name?:string;suggested_specification?:string;suggested_price_minor: number|null; relation: string; reasons: string[]; regions: Region[]};
export type PageCandidates = {document_sha256: string; page: number; page_count: number; review: {reasons: string[]}; warnings: string[]; candidates: Candidate[]};
export type ReviewRow = {code: string; name: string; specification: string; price_minor: number; currency: 'CNY'; price_field: 'base_sale_price'; channels: ('mini_program'|'wechat_shop')[]; source_regions: Region[]; confirmation_note: string};

export function decimalFen(value: string): number|null {
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value.trim())) return null;
  const [whole, fraction=''] = value.trim().split('.');
  const amount = Number(whole)*100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(amount) && amount <= 1e12 ? amount : null;
}

import type {Mapping, Sheet} from './types';

export const columnNames = {
  item_id_column: '商品 ID',
  price_column: '活动价',
  final_price_column: '到手价',
  official_discount_column: '官方优惠',
  item_discount_column: '商品优惠',
  coupon_column: '优惠券',
  fixed_gift_column: '固定赠品',
  sku_column: 'SKU',
};
export const columns = Object.keys(columnNames) as (keyof typeof columnNames)[];
export const declarations = {
  coupon_column: 'no_coupon', fixed_gift_column: 'no_fixed_gift', sku_column: 'no_sku',
} as const;
export const rowNames = {header_row: '表头行', start_row: '起始行', end_row: '结束行'};
export type Draft = Record<keyof typeof columnNames | keyof typeof rowNames | 'order_gift_sheet', string> &
  Record<'no_coupon' | 'no_fixed_gift' | 'no_sku' | 'no_order_gift', boolean>;

export function columnLetter(index?: number): string {
  if (!index || !Number.isInteger(index) || index < 1 || index > 16384) return '';
  return columnLetter(Math.floor((index - 1) / 26)) + String.fromCharCode(65 + (index - 1) % 26);
}

export function mappingDraft(sheet: Sheet): Draft {
  const suggestion = sheet.suggested_mapping;
  const letters = Object.fromEntries(columns.map(key => [key, columnLetter(suggestion?.[key])]));
  return {
    ...letters, header_row: String(suggestion?.header_row ?? 1),
    start_row: String(suggestion?.start_row ?? 2), end_row: String(suggestion?.end_row ?? ''),
    no_coupon: false, no_fixed_gift: false, no_sku: false, no_order_gift: false, order_gift_sheet: '',
  } as Draft;
}

export function validateMapping(sheet: Sheet, draft: Draft): Mapping | string {
  const header = Number(draft.header_row), start = Number(draft.start_row), end = Number(draft.end_row);
  if (![header, start, end].every(Number.isSafeInteger) || header < 1 || header >= start || start > end ||
      end > (sheet.suggested_mapping.end_row ?? 1048576) || end - start >= 2000) {
    return '请核对行号。表头应在商品之前，起止行须在表内，最多选择 2000 行。';
  }
  const selected: Partial<Mapping> = {};
  const used = new Set<number>();
  for (const key of columns) {
    const value = draft[key].trim().toUpperCase();
    if (!value) continue;
    const number = [...value].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);
    if (!/^[A-Z]{1,3}$/.test(value) || number > 16384) {
      return '请为' + columnNames[key] + '填写表内的列字母，例如 A 或 AB。';
    }
    if (used.has(number)) return '多个字段选择了 ' + value + ' 列，请分别指定。';
    selected[key] = number;
    used.add(number);
  }
  if (!selected.item_id_column) return '请填写商品 ID 列。';
  if (!selected.price_column && !selected.final_price_column) return '活动价与到手价至少填写一列。';
  for (const key of Object.keys(declarations) as (keyof typeof declarations)[]) {
    if (Boolean(selected[key]) === draft[declarations[key]]) return '请指定' + columnNames[key] + '列，或勾选无' + columnNames[key] + '。';
  }
  return {sheet: sheet.name, header_row: header, start_row: start, end_row: end,
    ...selected, item_id_column: selected.item_id_column, no_coupon: draft.no_coupon,
    no_fixed_gift: draft.no_fixed_gift, no_sku: draft.no_sku, no_order_gift: draft.no_order_gift,
    ...(!draft.no_order_gift && draft.order_gift_sheet && {order_gift_sheet: draft.order_gift_sheet})};
}

import type {Inspection, Mapping} from './types';

export interface Choices {
  sheet: string;
  header: string;
  grain: string;
  code: string;
  price: string;
  product: string;
  confirmed?: boolean;
}

export function columnLetters(index: number) {
  if (!Number.isInteger(index) || index < 1 || index > 16384) return '';
  let letters = '';
  for (; index; index = Math.floor((index - 1) / 26)) {
    letters = String.fromCharCode(65 + (index - 1) % 26) + letters;
  }
  return letters;
}

export function parseColumnRef(raw: string) {
  const ref = raw.trim().toUpperCase();
  const n = /^[A-Z]{1,3}$/.test(ref)
    ? [...ref].reduce((value, c) => value * 26 + c.charCodeAt(0) - 64, 0)
    : /^[1-9]\d{0,4}$/.test(ref) ? Number(ref) : 0;
  return n <= 16384 ? n : 0;
}

const normalize = (value: unknown) => String(value ?? '').normalize('NFKC').replace(/\s/g, '').toUpperCase();
const grainFor = (name: string) => {
  if (/^(PLU(编码|码|CODE)?|商品编码(\(PLU\)|PLU)?|货号)$/.test(name)) return 'PLU';
  if (/^(SKU(编码|码|CODE)?|规格编码|商家SKU编码)$/.test(name)) return 'SKU';
  return '';
};
const target = (name: string) => /^(目标价|目标价格|到手价|目标到手价)(\(元\)|元)?$/.test(name);
const forbidden = (name: string) => /吊牌|折扣|折率|RRP|DISCOUNT|%|^=/.test(name);

export function suggestInitialChoices(inspection: Inspection): Choices {
  let best: Choices = {sheet: inspection.sheets[0]?.name ?? '', header: '1', grain: '', code: '', price: '', product: ''};
  let score = 0;
  for (const sheet of inspection.sheets) {
    for (const row of sheet.rows) {
      const cells = row.values.slice(0, 40).map(normalize);
      const code = cells.findIndex(grainFor);
      const price = cells.findIndex(target);
      const rank = Number(code >= 0) + Number(price >= 0);
      if (rank <= score) continue;
      score = rank;
      best = {sheet: sheet.name, header: String(row.number), grain: code < 0 ? '' : grainFor(cells[code]),
        code: code < 0 ? '' : String(code + 1), price: price < 0 ? '' : String(price + 1), product: ''};
    }
  }
  return best;
}

export function validateMappingChoices(inspection: Inspection, choices: Choices): {error: string; mapping?: Mapping} {
  const {sheet, header, grain, confirmed} = choices;
  const current = inspection.sheets.find(item => item.name === sheet);
  if (!current) return {error: '请选择原表中的工作表。'};
  if (!/^[1-9]\d{0,2}$/.test(header) || +header > 100) return {error: '表头行请填 1 至 100 的整数。'};
  if (grain !== 'PLU' && grain !== 'SKU') return {error: '请选择按商品还是按规格核价。'};
  if (choices.product && grain !== 'SKU') return {error: '仅按 SKU 核价时可选商品编码辅助列。'};
  const [code, price, product] = [choices.code, choices.price, choices.product].map(parseColumnRef);
  const columns = choices.product ? [code, price, product] : [code, price];
  if (columns.includes(0)) return {error: '请填写有效的列字母 A 至 XFD 或列号 1 至 16384。'};
  if (new Set(columns).size !== columns.length) return {error: '编码、目标价和辅助列不能重复。'};
  const row = current.rows.find(item => item.number === +header);
  const visible = (n: number) => +header <= 8 && n <= 40;
  const name = (n: number) => visible(n) ? normalize(row?.values[n - 1]) : '';
  if (columns.some(n => visible(n) && (!name(n) || forbidden(name(n))))) {
    return {error: '请检查表头。不能选择空列、公式、吊牌价、折扣或折率。'};
  }
  if (target(name(code)) || grainFor(name(code)) && grainFor(name(code)) !== grain ||
      product && (target(name(product)) || grainFor(name(product)) === 'SKU')) {
    return {error: '编码列与核价粒度不符，请核对商品和规格编码。'};
  }
  if (grainFor(name(price))) return {error: '目标价请选实际金额所在列。'};
  if (columns.some(n => !visible(n)) && !confirmed) return {error: '部分字段超出预览，请核对原表并勾选确认。'};
  return {error: '', mapping: {sheet, header_row: +header, code_column: code, price_column: price, grain,
    ...(product ? {product_column: product} : {})}};
}

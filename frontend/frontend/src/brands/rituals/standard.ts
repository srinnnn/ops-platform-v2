import {channels} from './constants';
import type {Candidate, ConfirmationReview, Decision, PageNotes, PageReview, Pages, ReviewDocument, StandardRow} from './types';

const maxMinor = 10 ** 12;

export function parseDecimalFen(raw: string): number | null {
  if (typeof raw !== 'string' || !/^(?:0|[1-9]\d{0,10})(?:\.\d{1,2})?$/.test(raw)) return null;
  const [yuan, fraction = ''] = raw.split('.');
  const minor = Number(yuan + fraction.padEnd(2, '0'));
  return Number.isSafeInteger(minor) && minor <= maxMinor ? minor : null;
}

export function formatMinorYuan(minor: number) {
  const digits = String(Math.abs(minor)).padStart(3, '0');
  return (minor < 0 ? '-' : '') + digits.slice(0, -2) + '.' + digits.slice(-2);
}

export function validateBatchId(raw: string) {
  return !raw || /[\s\x00-\x1f]/.test(raw) || Array.from(raw).length > 160
    ? '请填写 1 至 160 个字符的批次编号，不能包含空白。' : '';
}

export function validatePdfs(files: File[]) {
  if (!files.length || files.length > 10) return '请选择 1 至 10 份 PDF。';
  if (files.some(file => !/\.pdf$/i.test(file.name) || !file.size)) return '请选择非空的 .pdf 文件。';
  if (files.some(file => file.size > 20 * 1024 * 1024)) return '单份 PDF 不能超过 20 MiB，请缩小文件后重选。';
  if (files.reduce((n, file) => n + file.size, 0) > 25 * 1024 * 1024) return 'PDF 总大小不能超过 25 MiB，请重新选择。';
  return '';
}

export function needsPageNote(page: PageReview) {
  return page.text_chars === 0 || page.image_count > 0 || page.reasons.some(reason =>
    reason === 'TEXT_UNAVAILABLE_MANUAL_REVIEW_REQUIRED' || reason === 'IMAGE_CONTENT_REQUIRES_VISUAL_REVIEW');
}

// 同款多页保留所有出处，建议价冲突时由运营核定。
export function collectCandidates(documents: ReviewDocument[]) {
  const candidates = new Map<string, Candidate>();
  for (const document of documents) {
    for (const candidate of document.candidates ?? []) {
      const previous = candidates.get(candidate.code);
      if (!previous) candidates.set(candidate.code, {...candidate, regions: [...candidate.regions]});
      else {
        previous.regions.push(...candidate.regions);
        if (previous.suggested_price_minor !== candidate.suggested_price_minor) previous.suggested_price_minor = null;
      }
    }
  }
  return [...candidates.values()];
}

interface ConfirmationInput {
  batchId: string;
  documents: ReviewDocument[];
  selectedPages: Pages;
  scopeAttested: Record<string, boolean>;
  reviewedPages: Pages;
  pageNotes: PageNotes;
  candidateCodes: string[];
  decisions: Record<string, Decision>;
}

export function buildConfirmationReview({
  batchId, documents, selectedPages, scopeAttested, reviewedPages, pageNotes, candidateCodes, decisions,
}: ConfirmationInput): {error: string; review: ConfirmationReview | null} {
  const invalid = (error: string) => ({error, review: null});
  const error = validateBatchId(batchId);
  if (error) return invalid(error);
  const hashes = documents.map(doc => doc.sha256);
  if (!hashes.length || new Set(hashes).size !== hashes.length) return invalid('请预解析 PDF，并移除重复的文件。');
  for (const doc of documents) {
    const sha = doc.sha256;
    const pages = selectedPages[sha];
    if (!pages?.length || new Set(pages).size !== pages.length || pages.length !== doc.selected_pages.length ||
        pages.some(n => !Number.isInteger(n) || n < 1 || n > doc.page_count || !doc.selected_pages.includes(n))) {
      return invalid('请重新核对 ' + doc.name + ' 的选中页码并预解析。');
    }
    for (const n of pages) {
      const page = doc.page_reviews.find(p => p.page === n);
      const label = doc.name + ' 第 ' + n + ' 页';
      if (!page || !reviewedPages[sha]?.includes(n)) return invalid('请查看并确认 ' + label + ' 的原图。');
      if (needsPageNote(page) && !pageNotes[sha]?.[n]?.trim()) return invalid('请填写 ' + label + ' 的人工核对说明。');
    }
    if (scopeAttested[sha] !== true) return invalid('请确认 ' + doc.name + ' 已选全本期上新涉及页码。');
  }

  const rows: StandardRow[] = [];
  const excluded_codes: Record<string, string> = {};
  const codes = new Set([...candidateCodes, ...documents.flatMap(doc => doc.candidates?.map(c => c.code) ?? [])]);
  for (const code of codes) {
    const decision = decisions[code];
    if (!decision) return invalid('请确认款号 ' + code + ' 是否纳入核价。');
    if (decision.kind === 'exclude') {
      if (!decision.reason.trim()) return invalid('请填写款号 ' + code + ' 的排除原因。');
      excluded_codes[code] = decision.reason.trim();
      continue;
    }
    const row = decision.row;
    if (row.code !== code || !/^\d{6,12}$/.test(code) || !row.name.trim() || !row.specification.trim())
      return invalid('请核对款号 ' + code + ' 的名称和规格。');
    if (!Number.isSafeInteger(row.price_minor) || row.price_minor < 0 || row.price_minor > maxMinor ||
        row.currency !== 'CNY' || row.price_field !== 'base_sale_price')
      return invalid('请填写款号 ' + code + ' 的非负标准价，最多两位小数。');
    if (!row.channels.length || new Set(row.channels).size !== row.channels.length ||
        !row.channels.every(channel => channels.includes(channel))) return invalid('请为款号 ' + code + ' 选择核验渠道。');
    if (!row.source_regions.length || row.source_regions.some(region =>
      !hashes.includes(region.document_sha256) || !selectedPages[region.document_sha256].includes(region.page)))
      return invalid('款号 ' + code + ' 的出处不在选中页内，请重新核对页码。');
    rows.push(row);
  }
  if (!rows.length) return invalid('请至少纳入一个款号，再确认标准。');
  return {error: '', review: {
    batch_id: batchId, documents: hashes, selected_pages: selectedPages, scope_attested: scopeAttested,
    page_reviews: reviewedPages, page_notes: pageNotes, rows, excluded_codes,
  }};
}

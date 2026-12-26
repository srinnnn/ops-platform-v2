import {
  INNO_ORIGIN, InnoError, PROMOTION_PATH, checkPagination, isPrivateControl, readPage, readQuery,
  requireCapture, validMerchantId, verifyMerchantSubject,
} from './inno-api.mjs';

const kinds = new Map([['商品金额', 'AMOUNT_OFF'], ['商品数量', 'QUANTITY_DISCOUNT']]);

function counter(doc, selector) {
  const nodes = doc.querySelectorAll(selector);
  checkPagination(nodes.length === 1 && !isPrivateControl(nodes[0]));
  const raw = (nodes[0].value ?? nodes[0].textContent).trim();
  checkPagination(/^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)));
  return Number(raw);
}

function promotionPage(doc, page, listing, seen, activities) {
  const {total, size, pages} = listing;
  checkPagination(counter(doc, '#pageCurrent') === page && counter(doc, '#totalRecords') === total &&
    counter(doc, '#totalPages') === pages && counter(doc, '#pageSize') === size);
  const links = doc.querySelectorAll('a[href*="rule_id="][href*="act=edit"]');
  checkPagination(links.length === Math.min(size, total - (page - 1) * size));
  for (const link of links) {
    const href = link.getAttribute('href');
    const base = INNO_ORIGIN + PROMOTION_PATH;
    checkPagination(URL.canParse(href, base));
    const url = new URL(href, base);
    const id = url.searchParams.get('rule_id');
    const row = link.closest('tr');
    checkPagination(validMerchantId(id) && url.href === base + '?act=edit&rule_id=' + id &&
      !seen.has(id) && row?.cells.length === 6);
    seen.add(id);
    const [name, label, , starts_at, ends_at] = [...row.cells].map(cell => cell.textContent.trim());
    const kind = kinds.get(label);
    if (kind) {
      requireCapture(name && starts_at && ends_at);
      activities.push({rule_id: id, name, kind, starts_at, ends_at});
    }
  }
}

export async function listPromotions({fetchImpl, parseHtml} = {}) {
  const client = {fetchImpl, parseHtml};
  const first = await readPage(PROMOTION_PATH, client);
  verifyMerchantSubject(first);
  const total = counter(first, '#totalRecords');
  const size = counter(first, '#pageSize');
  const pages = counter(first, '#totalPages');
  checkPagination(size > 0 && pages <= 500 && (pages === Math.ceil(total / size) || (!total && pages === 1)));
  const seen = new Set(), activities = [];
  const listing = {total, size, pages};
  promotionPage(first, 1, listing, seen, activities);
  for (let page = 2; page <= pages; page++) {
    const body = {act: 'query', start_date: '', end_date: '', record_count: total, page_size: size,
      page, page_count: pages, start: (page - 2) * size, init: 1};
    const {data, doc} = await readQuery(PROMOTION_PATH + '?is_ajax=1', body, client);
    const f = data.filter;
    checkPagination(String(f?.page) === String(page) && String(f.page_size) === String(size) &&
      String(f.record_count) === String(total) && String(f.page_count) === String(pages) &&
      (data.page_count == null || String(data.page_count) === String(pages)) &&
      (f.start == null || String(f.start) === String((page - 1) * size)) && !f.start_date && !f.end_date);
    promotionPage(doc, page, listing, seen, activities);
  }
  checkPagination(seen.size === total);
  return {activities, listing: {total, pages}};
}

const ruleFields = new Set([
  'act', 'rule_type', 'rule_id', 'rule_name', 'condition_type', 'start_time', 'end_time', 'time_type',
  'limit_weekdays', 'limit_days', 'valid_start_time', 'valid_end_time', 'goods_ids',
]);
// 积分开关在后台表单中的名称以一个空格开头，不对字段名做 trim。
const ruleChecks = new Set([
  'is_enable', 'is_limit', 'is_allow_coupon', ' is_allow_point', 'is_allow_cashcoupon',
  'restore_market_price', 'is_allow_redpack', 'is_allow_balance', 'user_rank[]',
]);

export function parsePromotionDetail(doc, scope) {
  const subject = verifyMerchantSubject(doc);
  const forms = doc.querySelectorAll('form#rule_form');
  requireCapture(forms.length === 1);
  const controls = [...forms[0].querySelectorAll('input[name],select[name]')];
  const active = new Set();
  const tiers = new Set();
  const amount = scope.kind === 'AMOUNT_OFF';
  for (const el of controls) {
    if (!el.name.startsWith('gift_type[') || !el.checked) continue;
    const match = /^gift_type\[[1-9]\d*\]\[([1-9]\d*)\]\[([68])\]$/.exec(el.name);
    requireCapture(match && !isPrivateControl(el) && el.type === 'checkbox' && match[2] === (amount ? '8' : '6') &&
      el.value === match[2] && !tiers.has(match[1]));
    tiers.add(match[1]);
    active.add(el.name);
    active.add(el.name.replace('gift_type[', 'gift_val['));
    active.add('condition_number[' + match[1] + ']');
  }
  requireCapture(tiers.size > 0);

  const fields = [];
  const singles = new Map();
  const goods = new Map();
  for (const el of controls) {
    const {name, type} = el;
    const radio = name === 'is_all_goods';
    if (!radio && !ruleFields.has(name) && !ruleChecks.has(name) && !active.has(name)) continue;
    const checkbox = ruleChecks.has(name) || name.startsWith('gift_type[');
    requireCapture(!el.disabled && !isPrivateControl(el) &&
      (radio ? type === 'radio' : checkbox ? type === 'checkbox' : !['radio', 'checkbox'].includes(type)));
    const value = el.value;
    if (radio) {
      requireCapture(!goods.has(value));
      goods.set(value, el.checked);
    } else if (name !== 'user_rank[]') {
      requireCapture(!singles.has(name));
      singles.set(name, value);
    }
    fields.push({name, value, checked: checkbox || radio ? el.checked : null});
  }
  requireCapture(goods.size === 2 && goods.has('0') && goods.has('1') && goods.get('0') !== goods.get('1') &&
    [...active].every(name => singles.get(name)?.trim()));
  requireCapture(singles.get('rule_type') === '0' && singles.get('rule_id') === scope.rule_id &&
    singles.get('rule_name') === scope.name && singles.get('condition_type') === (amount ? '1' : '2') &&
    singles.get('start_time') === scope.starts_at && singles.get('end_time') === scope.ends_at,
    'PROMOTION_CHANGED', '活动和列表信息不一致，请重新选择活动并取数。');
  return {subject, fields};
}

function parseMerchantJSON(raw) {
  requireCapture(typeof raw === 'string');
  try {
    return JSON.parse(raw);
  } catch {
    throw new InnoError('INCOMPLETE_CAPTURE', '商家商品数据格式有变化，请核对指定商品。');
  }
}

function selectedIds(raw) {
  const ids = parseMerchantJSON(raw);
  requireCapture(ids && typeof ids === 'object' && !Array.isArray(ids));
  const keys = Object.keys(ids);
  // 只允许一层编号映射，同时拒绝会被 JSON 解析覆盖的重复键。
  requireCapture(keys.length > 0 && keys.length === raw.split(':').length - 1 &&
    keys.every(id => validMerchantId(id) && ids[id] === id));
  return new Set(keys);
}

async function readSelection(client, raw) {
  const ids = selectedIds(raw);
  const {data, doc} = await readQuery(PROMOTION_PATH + '?act=goods_query',
    {goods_ids: raw, keyword: '', show_select: '1'}, client);
  const returned = selectedIds(data.goods_obj);
  const items = doc.querySelectorAll('[name="rule_goods_id"]');
  requireCapture(data.count === ids.size && returned.size === ids.size && items.length === ids.size &&
    [...returned].every(id => ids.has(id)));

  const rows = [], codes = new Set();
  let rapido_titles = 0, beanpole_titles = 0;
  for (const el of items) {
    const item = el.closest('li');
    requireCapture(item && !isPrivateControl(el) && el.type === 'checkbox' && el.checked && !el.disabled);
    const id = el.value;
    requireCapture(ids.has(id) && el.getAttribute('goods_id') === id &&
      item.querySelectorAll('[name="rule_goods_id"]').length === 1 &&
      item.querySelectorAll('.cont').length === 1);
    ids.delete(id);
    const title = item.querySelector('.cont').textContent;
    if (/RAPIDO/i.test(title)) rapido_titles++;
    if (/BEANPOLE/i.test(title)) beanpole_titles++;
    const lines = [...item.querySelectorAll('p')].map(p => p.textContent.trim()).filter(s => s.startsWith('货号：'));
    const code = lines[0]?.slice(3).trim();
    requireCapture(lines.length === 1 && code && !/[,，\s]/.test(code) && !codes.has(code));
    codes.add(code);
    rows.push({id, code, checked: true});
  }
  return {error: 0, count: data.count, goods_obj: data.goods_obj, rows, rapido_titles, beanpole_titles};
}

function brandFilters(doc) {
  verifyMerchantSubject(doc);
  const declarations = [...doc.querySelectorAll('script')].flatMap(script =>
    [...script.textContent.matchAll(/\bvar\s+optionsListJSON\s*=\s*\x60([^\x60]+)\x60/g)]);
  requireCapture(declarations.length === 1);
  const options = parseMerchantJSON(declarations[0][1]);
  requireCapture(Array.isArray(options));
  const filters = ['RAPIDO', 'BEANPOLE', 'BEANPOLE SPORT'].map(name => {
    const matches = options.filter(option => option?.goods_brand_name === name);
    requireCapture(matches.length === 1 && validMerchantId(matches[0].goods_brand_id));
    return matches[0].goods_brand_id;
  });
  requireCapture(new Set(filters).size === 3 && filters[0] === '190');
  return filters;
}

async function readBrandEvidence(client, rows) {
  // 商品标题只用于计数。归属按商品目录的筛选项、返回总数及首屏编号和货号交叉核对。
  const filters = brandFilters(await readPage('/inno/goods.php?act=list', client));
  const byId = new Map(rows.map(row => [row.id, row.code]));
  const keyword = rows.map(row => row.code).join(',');
  const stats = [], sampled = new Set();
  for (const brand of ['0', ...filters]) {
    const body = {act: 'query', cat_id: '-1', vcat_id: '0', brand_id: '66', goods_brand_id: brand,
      is_on_sale: '-1', sale_type: '-1', sale_kind: '-1', keyword, search_type: '0', page: 1, init: 1};
    const {data, doc} = await readQuery('/inno/goods.php?is_ajax=1', body, client);
    const f = data.filter;
    requireCapture(String(f?.goods_brand_id) === brand && String(f.brand_id) === '66' && String(f.page) === '1');
    const count = Number(f.record_count);
    const size = Number(f.page_size ?? 15);
    const sample = [...doc.querySelectorAll('input[name="checkboxes[]"]')].map(el => {
      requireCapture(!isPrivateControl(el));
      return {id: el.value, code: el.closest('tr')?.cells[3]?.textContent.trim()};
    });
    requireCapture(/^\d+$/.test(f.record_count) && count <= rows.length && Number.isSafeInteger(size) && size > 0 &&
      sample.length === Math.min(size, count) && new Set(sample.map(row => row.id)).size === sample.length &&
      sample.every(row => row.code && byId.get(row.id) === row.code && !sampled.has(row.id)));
    if (brand === '0') requireCapture(count === rows.length);
    else for (const row of sample) sampled.add(row.id);
    stats.push({brand, count, sample});
  }
  requireCapture(stats.slice(1).reduce((total, stat) => total + stat.count, 0) <= rows.length);
  return {filters, stats};
}

export async function collectPromotion({fetchImpl, parseHtml, scope}) {
  const client = {fetchImpl, parseHtml};
  const {activities, listing} = await listPromotions(client);
  const current = activities.find(item => item.rule_id === scope?.rule_id);
  requireCapture(current && current.name === scope.name && current.kind === scope.kind,
    'PROMOTION_CHANGED', '未找到匹配的促销活动，请重新选择活动并取数。');
  const path = PROMOTION_PATH + '?act=edit&rule_id=' + current.rule_id;
  const before = parsePromotionDetail(await readPage(path, client), current);
  let selection = null, evidence = null;
  if (before.fields.some(el => el.name === 'is_all_goods' && el.value === '0' && el.checked)) {
    selection = await readSelection(client, before.fields.find(el => el.name === 'goods_ids')?.value);
    evidence = await readBrandEvidence(client, selection.rows);
  }
  const last = await readPage(path, client);
  let after;
  try {
    after = parsePromotionDetail(last, current);
  } catch (error) {
    if (error.code !== 'INCOMPLETE_CAPTURE') throw error;
    throw new InnoError('PROMOTION_CHANGED', '活动详情已变化，请核对商家后台后重新取数。');
  }
  requireCapture(JSON.stringify(before) === JSON.stringify(after),
    'PROMOTION_CHANGED', '读取期间活动配置发生变化，请重新取数。');
  return {scope: current, listing, packet: {before, after, selection}, evidence};
}
